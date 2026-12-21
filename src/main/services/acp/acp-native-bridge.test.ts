import { getIsolatedDesktopLifetime } from '../isolated-desktop/desktop-lifetime.ts'
import { mkdirSync } from 'node:fs'
import { readSkillTool } from '../../tools/read-skill-tool.ts'
import { setSkillsForTest } from '../skills/skills-registry.ts'
import {
  createSkillActivationTurn,
  MAX_MODEL_SKILL_CONTEXT_BYTES,
  runWithSkillActivationTurn,
} from '../skills/skill-activation.ts'
import { clearThreadReadRoots, threadReadRoots } from '../security/thread-read-roots.ts'
import { queueInlineCanvasReference, runWithInlineCanvas } from '../inline-canvas-context.ts'
import type { StreamChunk } from '@shared/types'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { readDecisionLog } from '../security/decision-log-store.ts'
import { storageGet, storageSet } from '../storage/storage.ts'
import { drainWriteQueue } from '../storage/write-queue.ts'
import { z } from 'zod'
import { setTimeout as delay } from 'node:timers/promises'
import { asTurnTreeId } from '@copse/agent/hooks/turn-tree.ts'
import {
  clearActiveRunThread,
  getActiveRunTurnTreeId,
  runWithActiveRunIdentity,
  setActiveRunTurnTreeId,
} from '../thread-models.ts'
import { runWithThreadResourceStateLookup } from '../thread-resource-fence.ts'
import { runBackgroundTool } from '../../tools/background-process-tool.ts'
import { TaskSupervisor } from '../supervisor/task-supervisor.ts'
import { FileSupervisedTaskStore } from '../supervisor/task-store.ts'
import {
  hasBackgroundCompletionWake,
  installBackgroundProcessSupervisor,
} from '../exec/supervised-background-process.ts'
import { stopAllBackgroundProcesses } from '../exec/background-process.ts'
import {
  setBackgroundCompletionWakeHandler,
  type BackgroundCompletionWakeRequest,
} from '../exec/background-completion-wake.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { LoggingMessageNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { ToolRegistry, setPermissionGateForTests } from '../tool-registry.ts'
import {
  clearAbandonedVerdictsForTest,
  parkedApprovalCount,
  requestApproval,
  setApprovalHandler,
  type ApprovalResponse,
} from '../approval.ts'
import { getAdvisorContext } from '../advisor-runner-context.ts'
import {
  startAcpNativeBridge,
  activeBridgeToolNames,
  BRIDGE_TOOL_NAMES,
  BRIDGE_MCP_SERVER_NAME,
  bridgedWorkspaceWritePaths,
  bridgedNativeToolsOffered,
  dropAcpBridgeDelegation,
  noteAcpBridgeDelegation,
  takeAcpBridgeDelegation,
} from './acp-native-bridge.ts'
import type { AcpNativeBridge } from './acp-native-bridge.ts'
import { AcpTurnEnded } from './turn-end.ts'
import { setAcpToolCompletionHandler } from './tool-completion.ts'
import { expectRecord, recordArrayOrEmpty } from '@shared/unknown-value.ts'
import { at } from '@shared/array-utils.ts'
import { PluginRegistry } from '@copse/agent/plugins/plugin-registry.ts'
import { definePlugin } from '@copse/agent/plugins/plugin-manifest.ts'
import { setDefaultPluginRegistry } from '@copse/agent/plugins/default-plugin-registry.ts'
import {
  requireThreadExecutionContext,
  requireThreadExecutionOwner,
  runWithThreadExecutionContext,
  type ThreadExecutionContext,
  type ThreadExecutionOwner,
} from '../thread-execution-context.ts'
import {
  createAgentInitiatedTurnLease,
  type AgentInitiatedTurnClaim,
} from './agent-initiated-turn.ts'
import { peerPromptSender, sendThreadPromptTool } from '../../tools/thread-tools.ts'
import { createThread } from '../thread-store.ts'
import { getAgentExecutionRoot } from '../execution-root.ts'
import { suggestModelTool } from '../../tools/model-classifier-tool.ts'
import {
  preflightWorktreeTool,
  prepareWorktreeTool,
} from '../../tools/worktree-preparation-tool.ts'
import { browserShowTool } from '../../tools/browser-tools.ts'
import { getSetting, setSetting } from '../storage/settings.ts'
import { savedMachineTool } from '../../tools/saved-machine-tool.ts'
import { SAVED_MACHINE_LOOKUP } from '../saved-machine-availability.ts'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import {
  clearMcpToolPermissionTargets,
  registerMcpToolPermissionTarget,
} from '../security/tool-permissions.ts'

/**
 * The native-tool MCP bridge (issue #602, tier 2) exposes a curated slice of
 * the ToolRegistry over localhost HTTP for external ACP agents. These tests
 * drive it as a real MCP client would: JSON-RPC over stateless streamable
 * HTTP, bearer-token gated.
 */

function deferredSignal(): {
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
} {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

describe('bridgedWorkspaceWritePaths', () => {
  it('attributes successful native file edits to the ACP workspace audit', () => {
    assert.deepEqual(bridgedWorkspaceWritePaths('write_file', { path: './index.html' }), [
      './index.html',
    ])
    assert.deepEqual(
      bridgedWorkspaceWritePaths('rename_file', { from: 'old.css', to: 'styles.css' }),
      ['old.css', 'styles.css'],
    )
    assert.deepEqual(
      bridgedWorkspaceWritePaths('apply_patch', {
        input:
          '*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n-x\n+y\n*** Add File: c.ts\n+z\n*** End Patch',
      }),
      ['a.ts', 'b.ts', 'c.ts'],
    )
    assert.deepEqual(bridgedWorkspaceWritePaths('apply_patch', { input: 42 }), [])
    assert.deepEqual(bridgedWorkspaceWritePaths('read_file', { path: 'index.html' }), [])
    assert.deepEqual(bridgedWorkspaceWritePaths('delete_file', { path: 42 }), [])
  })
})

function testRegistry(executed: string[]): ToolRegistry {
  const registry = new ToolRegistry()
  registry.register({
    name: 'staged_diffs',
    description: 'List pending proposed file edits',
    // Shapes that diverge between JSON Schema flavors: openapi-3.0 renders
    // these as `nullable: true` / boolean `exclusiveMinimum`, which the
    // Anthropic API rejects when the agent forwards bridge tool schemas.
    parameters: z.object({
      limit: z.number().int().gt(0).optional(),
      note: z.string().nullable().optional(),
    }),
    execute: () => {
      executed.push('staged_diffs')
      return Promise.resolve('no pending diffs')
    },
  })
  registry.register({
    name: 'run_shell',
    description: 'Run a shell command',
    parameters: z.object({ command: z.string() }),
    execute: ({ command }) => {
      executed.push(`run_shell:${command}`)
      return Promise.resolve(`ran ${command}`)
    },
  })
  registry.register({
    name: 'request_write_access',
    description: 'Give this thread its own worktree',
    parameters: z.object({ branch_name: z.string().optional() }),
    execute: () => {
      executed.push('request_write_access')
      return Promise.resolve('This thread now has its own worktree at /worktrees/t.')
    },
  })
  registry.register({
    name: 'ask_user',
    description: 'Native-loop orchestration tool; not bridgeable',
    parameters: z.object({ question: z.string() }),
    execute: () => Promise.resolve('should never run over the bridge'),
  })
  return registry
}

/** A worktree-mode turn context, as the dispatcher would resolve and bind it. */
function worktreeContext(threadId: string, root: string): ThreadExecutionContext {
  return {
    projectId: 'project-1',
    threadId,
    projectRoot: '/project/checkout',
    root,
    checkoutMode: 'worktree',
    branch: `copse/${threadId}`,
  }
}

// SDK HTTP transports declare sessionId as string | undefined, which conflicts
// with Transport's optional string under exactOptionalPropertyTypes. Forward
// the stateless connection without that property, retaining live callbacks.
function testHttpTransport(bridge: AcpNativeBridge): Transport {
  const http = new StreamableHTTPClientTransport(new URL(bridge.url), {
    requestInit: { headers: { authorization: `Bearer ${bridge.token}` } },
  })
  const transport: Transport = {
    start: () => http.start(),
    send: (message, options) => http.send(message, options),
    close: () => http.close(),
    setProtocolVersion: (version) => {
      http.setProtocolVersion(version)
    },
  }
  Object.defineProperties(transport, {
    onclose: {
      get: () => http.onclose,
      set: (callback: () => void) => {
        http.onclose = callback
      },
    },
    onerror: {
      get: () => http.onerror,
      set: (callback: (error: Error) => void) => {
        http.onerror = callback
      },
    },
    onmessage: {
      get: () => http.onmessage,
      set: (callback: NonNullable<Transport['onmessage']>) => {
        http.onmessage = callback
      },
    },
  })
  return transport
}

async function rpc(
  bridge: AcpNativeBridge,
  body: unknown,
  token = bridge.token,
): Promise<{ status: number; json: unknown }> {
  const response = await fetch(bridge.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  // Streamable HTTP may answer as SSE; unwrap the single data event if so.
  const dataLine = text
    .split('\n')
    .find((line) => line.startsWith('data:'))
    ?.slice(5)
  const payload = dataLine ?? text
  return { status: response.status, json: payload ? JSON.parse(payload) : null }
}

function rpcResult(response: Awaited<ReturnType<typeof rpc>>): Record<string, unknown> {
  return expectRecord(expectRecord(response.json)['result'])
}

function contentText(response: Awaited<ReturnType<typeof rpc>>): string | undefined {
  const first = recordArrayOrEmpty(rpcResult(response)['content'])[0]
  return typeof first?.['text'] === 'string' ? first['text'] : undefined
}

const LIST_TOOLS = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }

function initialized(): unknown[] {
  return [
    {
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '0' },
      },
    },
  ]
}

describe('startAcpNativeBridge', () => {
  it('binds desktop authority to a live owning turn beyond the HTTP response', async () => {
    const registry = new ToolRegistry()
    const observed: { call: AbortSignal; lifetime: AbortSignal }[] = []
    registry.register({
      name: 'isolated_copse',
      description: 'Desktop lifecycle boundary fixture',
      parameters: z.object({ action: z.literal('start') }),
      execute: (_args, signal) => {
        assert.deepEqual(requireThreadExecutionOwner(), {
          projectId: 'project-1',
          threadId: 'desktop-owner',
        })
        const lifetime = getIsolatedDesktopLifetime()
        assert.ok(lifetime)
        observed.push({ call: signal, lifetime })
        return Promise.resolve('started')
      },
    })
    const session = new AbortController()
    bridge = await startAcpNativeBridge(registry, session.signal, { threadId: 'desktop-owner' })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('desktop-owner', '/worktrees/desktop-owner'))
    for (const init of initialized()) await rpc(bridge, init)
    const call = {
      jsonrpc: '2.0',
      id: 91,
      method: 'tools/call',
      params: { name: 'isolated_copse', arguments: { action: 'start' } },
    }
    assert.equal(rpcResult(await rpc(bridge, call))['isError'], true)
    assert.equal(observed.length, 0)
    const firstTurn = new AbortController()
    bridge.setTurnSignal(firstTurn.signal)
    assert.equal(contentText(await rpc(bridge, call)), 'started')
    await delay(20)
    const first = observed[0]
    assert.ok(first)
    assert.equal(first.call.aborted, true)
    assert.equal(first.lifetime.aborted, false)
    firstTurn.abort()
    assert.equal(first.lifetime.aborted, true)
    assert.equal(rpcResult(await rpc(bridge, call))['isError'], true)
    assert.equal(observed.length, 1)
    const nextTurn = new AbortController()
    bridge.setTurnSignal(nextTurn.signal)
    assert.equal(contentText(await rpc(bridge, call)), 'started')
    const second = observed[1]
    assert.ok(second)
    assert.equal(second.lifetime.aborted, false)
    session.abort()
    assert.equal(second.lifetime.aborted, true)
  })

  it('serves progressive skills through real authenticated HTTP with isolated prompt budgets and no stale access', async () => {
    const root = mkdtempSync(join(tmpdir(), 'copse-acp-skills-'))
    const skillRoot = join(root, 'tiny')
    mkdirSync(skillRoot)
    writeFileSync(
      join(skillRoot, 'SKILL.md'),
      '---\nname: tiny\ndescription: Tiny workflow\n---\nRead reference.md.',
    )
    writeFileSync(join(skillRoot, 'reference.md'), 'ACP-TINY-RESULT')
    setSkillsForTest([
      {
        name: 'tiny',
        description: 'Tiny workflow',
        source: 'project',
        skillRoot,
        skillPath: join(skillRoot, 'SKILL.md'),
        disableModelInvocation: false,
        paths: [],
        externalLinks: [],
        missingReferences: [],
      },
    ])
    const registry = new ToolRegistry()
    registry.register(readSkillTool)
    const parent = createSkillActivationTurn([], ['read_skill'], MAX_MODEL_SKILL_CONTEXT_BYTES)
    const controller = new AbortController()
    const first = await runWithSkillActivationTurn(parent, () =>
      startAcpNativeBridge(registry, controller.signal, { threadId: 'skills-one' }),
    )
    const second = await startAcpNativeBridge(registry, controller.signal, {
      threadId: 'skills-two',
    })
    assert.ok(first)
    assert.ok(second)
    // #4125: each bridge is mounted under its own name, which no config can predict.
    assert.match(first.serverName, /^copse-[a-z0-9]{8}$/)
    assert.notEqual(first.serverName, second.serverName)
    const read = (target: AcpNativeBridge, path?: string): ReturnType<typeof rpc> =>
      rpc(target, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_skill', arguments: { name: 'tiny', ...(path ? { path } : {}) } },
      })
    try {
      first.setExecutionContext({
        ...worktreeContext('skills-one', root),
        projectId: 'skill-boundaries',
      })
      second.setExecutionContext({
        ...worktreeContext('skills-two', root),
        projectId: 'skill-boundaries',
      })
      assert.match(
        contentText(await read(first)) ?? '',
        /unavailable outside a supported coding-agent turn/,
      )
      first.setSkillActivationTurn(createSkillActivationTurn([], first.toolNames))
      second.setSkillActivationTurn(createSkillActivationTurn([], second.toolNames))
      const listed = recordArrayOrEmpty(rpcResult(await rpc(first, LIST_TOOLS))['tools'])
      assert.ok(listed.some((tool) => tool['name'] === 'read_skill'))
      assert.match(contentText(await read(first)) ?? '', /Read reference.md/)
      assert.match(contentText(await read(first, 'reference.md')) ?? '', /ACP-TINY-RESULT/)
      assert.match(contentText(await read(second, 'reference.md')) ?? '', /before loading/)
      assert.match(contentText(await read(second)) ?? '', /Read reference.md/)
      assert.equal(rpcResult(await read(first, '../outside.md'))['isError'], true)
      assert.equal(rpcResult(await read(first, '/etc/passwd'))['isError'], true)
      first.setSkillActivationTurn(
        createSkillActivationTurn([], first.toolNames, MAX_MODEL_SKILL_CONTEXT_BYTES),
      )
      assert.match(contentText(await read(first)) ?? '', /context limit/)
      assert.match(contentText(await read(second, 'reference.md')) ?? '', /ACP-TINY-RESULT/)
      first.setExecutionContext(null)
      first.setExecutionContext({
        ...worktreeContext('skills-one', root),
        projectId: 'skill-boundaries',
      })
      assert.match(
        contentText(await read(first)) ?? '',
        /unavailable outside a supported coding-agent turn/,
      )
      first.setSkillActivationTurn(createSkillActivationTurn([], first.toolNames))
      const turnAbort = new AbortController()
      turnAbort.abort()
      first.setTurnSignal(turnAbort.signal)
      assert.equal(rpcResult(await read(first))['isError'], true)
      assert.deepEqual(threadReadRoots('skills-one'), [])
      assert.deepEqual(threadReadRoots('skills-two'), [])
    } finally {
      await first.close()
      await second.close()
      setSkillsForTest([])
      clearThreadReadRoots()
      rmSync(root, { recursive: true, force: true })
    }
  })

  let bridge: AcpNativeBridge | null = null

  afterEach(async () => {
    setAcpToolCompletionHandler(null)
    setPermissionGateForTests(null)
    setDefaultPluginRegistry(null)
    setApprovalHandler(null)
    clearAbandonedVerdictsForTest()
    await setSetting('toolPermissionOverrides', {})
    clearMcpToolPermissionTargets()
    await bridge?.close()
    bridge = null
  })

  /**
   * A gate that really prompts: every run_shell call asks for approval through
   * the approval service, the way the permission gate does, so the bridge's
   * per-call abort reaches a live prompt.
   */
  function promptingGate(): {
    handlerCalls: () => number
    handlerSignal: () => AbortSignal | undefined
    started: () => Promise<void>
    release: (response: ApprovalResponse) => void
  } {
    let calls = 0
    let signal: AbortSignal | undefined
    let release: ((response: ApprovalResponse) => void) | undefined
    let markStarted: (() => void) | undefined
    let started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    setApprovalHandler(
      (_req, promptSignal) =>
        new Promise((resolve) => {
          calls++
          signal = promptSignal
          release = resolve
          markStarted?.()
          started = new Promise<void>((next) => {
            markStarted = next
          })
        }),
    )
    setPermissionGateForTests(async (check, gateSignal) => {
      if (check.toolName !== 'run_shell') return true
      const command = expectRecord(check.args)['command']
      const response = await requestApproval(
        { title: 'Run outside sandbox?', body: String(command), type: 'shell' },
        gateSignal,
      )
      return response.approved
    })
    return {
      handlerCalls: () => calls,
      handlerSignal: () => signal,
      started: () => started,
      release: (response) => release?.(response),
    }
  }

  const SHELL_CALL = {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'run_shell', arguments: { command: 'git worktree list --porcelain' } },
  }

  it('links identical bridge requests and their approvals by distinct execution IDs', async () => {
    const previousRoot = process.env['COPSE_WORKSPACE_DIR']
    const previousProjectId = storageGet('activeProjectId')
    const auditRoot = mkdtempSync(join(tmpdir(), 'copse-bridge-attribution-'))
    process.env['COPSE_WORKSPACE_DIR'] = auditRoot
    storageSet('activeProjectId', 'another-selected-project')
    try {
      const executed: string[] = []
      setPermissionGateForTests(
        async (_check, signal) =>
          (
            await requestApproval(
              { title: 'Run command?', body: 'git worktree list --porcelain', type: 'shell' },
              signal,
            )
          ).approved,
      )
      setApprovalHandler(async () => ({ approved: true, remember: false }))
      bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
        threadId: 'bridge-attribution',
        projectId: 'project-1',
      })
      assert.ok(bridge)
      bridge.setExecutionContext(worktreeContext('bridge-attribution', '/worktrees/attribution'))
      await rpc(bridge, SHELL_CALL)
      // A later session/turn can reuse both the transport ID and arguments.
      bridge.setExecutionContext(null)
      bridge.setExecutionContext(worktreeContext('bridge-attribution', '/worktrees/attribution'))
      await rpc(bridge, SHELL_CALL)
      const events = await readDecisionLog('project-1')
      const requests = events.filter((event) => event.kind === 'bridge-request')
      const approvals = events.filter((event) => event.verdict === 'approved')
      assert.equal(requests.length, 2)
      assert.equal(approvals.length, 2)
      assert.equal(new Set(requests.map((event) => event.bridgeExecutionId)).size, 2)
      for (const request of requests) {
        assert.ok(request.bridgeExecutionId)
        assert.equal(request.verdict, 'requested')
        const approval = approvals.find(
          (event) => event.bridgeExecutionId === request.bridgeExecutionId,
        )
        assert.ok(approval)
        assert.equal(approval.toolCallId, undefined)
        assert.equal(request.toolCallId, undefined)
        const detail = readFileSync(
          join(
            auditRoot,
            'project-1',
            'bridge-attribution',
            'blobs',
            `decision-${request.id}.detail.json`,
          ),
          'utf8',
        )
        assert.equal(
          detail,
          JSON.stringify({
            mcpRequestId: String(SHELL_CALL.id),
            arguments: SHELL_CALL.params.arguments,
          }),
        )
      }
    } finally {
      storageSet('activeProjectId', previousProjectId)
      await drainWriteQueue()
      if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
      else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
      rmSync(auditRoot, { recursive: true, force: true })
    }
  })

  it('offers request_write_access only to a bridge started for a deferred thread', async () => {
    const executed: string[] = []
    const listed = async (offerWriteAccess: boolean): Promise<string[]> => {
      const started = await startAcpNativeBridge(
        testRegistry(executed),
        new AbortController().signal,
        {
          threadId: `bridge-write-access-${String(offerWriteAccess)}`,
          offerWriteAccess,
        },
      )
      assert.ok(started)
      bridge = started
      for (const init of initialized()) await rpc(started, init)
      const tools = recordArrayOrEmpty(rpcResult(await rpc(started, LIST_TOOLS))['tools'])
      const refused = await rpc(started, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'request_write_access', arguments: {} },
      })
      const names = tools.map((tool) => String(tool['name']))
      // No turn is bound, so an offered call still fails, but not as unoffered.
      assert.equal(
        /not offered by this bridge/.test(contentText(refused) ?? ''),
        !offerWriteAccess,
        'a bridge that does not list the tool must also refuse to run it',
      )
      assert.deepEqual(started.toolNames.includes('request_write_access'), offerWriteAccess)
      await started.close()
      bridge = null
      return names
    }
    assert.ok(!(await listed(false)).includes('request_write_access'))
    assert.ok((await listed(true)).includes('request_write_access'))
  })

  it('tells the agent to end its turn after request_write_access, and no other tool', async () => {
    const executed: string[] = []
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId: 'bridge-write-access-note',
      offerWriteAccess: true,
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-write-access-note', '/worktrees/t'))
    for (const init of initialized()) await rpc(bridge, init)
    const started = bridge
    const call = (name: string, args: unknown, id: number): ReturnType<typeof rpc> =>
      rpc(started, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      })

    const granted = contentText(await call('request_write_access', { branch_name: 'fix it' }, 3))
    assert.match(granted ?? '', /own worktree at \/worktrees\/t/)
    assert.match(granted ?? '', /End your turn now/)
    const ordinary = contentText(await call('run_shell', { command: 'pwd' }, 4))
    assert.doesNotMatch(ordinary ?? '', /End your turn now/)
  })

  for (const useProgress of [true, false]) {
    it(`keeps a silent call alive with ${useProgress ? 'progress' : 'logging'} notifications and stops after completion`, async (t) => {
      setPermissionGateForTests(() => Promise.resolve(true))
      let started = (): void => {}
      const ready = new Promise<void>((resolve) => {
        started = resolve
      })
      let finish = (_result: string): void => {}
      const result = new Promise<string>((resolve) => {
        finish = resolve
      })
      const registry = testRegistry([])
      registry.register({
        name: 'run_shell',
        description: 'A silent command',
        parameters: z.object({ command: z.string() }),
        execute: () => {
          started()
          return result
        },
      })
      bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
        threadId: 'bridge-keepalive',
      })
      assert.ok(bridge)
      bridge.setExecutionContext(worktreeContext('bridge-keepalive', '/worktrees/bridge-keepalive'))
      const client = new Client({ name: 'keepalive-test', version: '0' })
      await client.connect(testHttpTransport(bridge))
      const notifications: unknown[] = []
      let received = (): void => {}
      const onNotification = (notification: unknown): void => {
        notifications.push(notification)
        received()
      }
      client.setNotificationHandler(LoggingMessageNotificationSchema, (notification) => {
        onNotification(notification.params)
      })
      t.mock.timers.enable({ apis: ['setInterval'] })
      const intervals = t.mock.method(globalThis, 'setInterval')
      const cleared = t.mock.method(globalThis, 'clearInterval')
      try {
        const call = client.callTool(
          { name: 'run_shell', arguments: { command: 'silent-command' } },
          undefined,
          useProgress ? { onprogress: onNotification } : {},
        )
        await ready
        assert.deepEqual(notifications, [], 'short calls must not generate keepalive noise')
        for (let index = 1; index <= 2; index++) {
          const next = new Promise<void>((resolve) => {
            received = resolve
          })
          t.mock.timers.tick(30_000)
          await next
          assert.deepEqual(
            notifications[index - 1],
            useProgress
              ? { progress: index, message: 'Tool call "run_shell" is still pending.' }
              : {
                  level: 'info',
                  logger: BRIDGE_MCP_SERVER_NAME,
                  data: 'Tool call "run_shell" is still pending.',
                },
          )
        }
        finish('command completed')
        assert.deepEqual(await call, { content: [{ type: 'text', text: 'command completed' }] })
        const timer = intervals.mock.calls.find((entry) => entry.arguments[1] === 30_000)?.result
        assert.ok(timer)
        assert.ok(cleared.mock.calls.some((entry) => entry.arguments[0] === timer))
        t.mock.timers.tick(300_000)
        assert.equal(notifications.length, 2)
      } finally {
        finish('cleanup')
        t.mock.timers.reset()
        await client.close()
      }
    })
  }

  it('stops after a notification send fails without changing the tool result', async (t) => {
    setPermissionGateForTests(() => Promise.resolve(true))
    let started = (): void => {}
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    let finish = (_result: string): void => {}
    const result = new Promise<string>((resolve) => {
      finish = resolve
    })
    const registry = testRegistry([])
    registry.register({
      name: 'run_shell',
      description: 'A silent command',
      parameters: z.object({ command: z.string() }),
      execute: () => {
        started()
        return result
      },
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-failed-keepalive',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-failed-keepalive', '/worktrees/t'))
    const client = new Client({ name: 'failed-keepalive-test', version: '0' })
    await client.connect(testHttpTransport(bridge))
    let attempts = 0
    const send = t.mock.method(
      StreamableHTTPServerTransport.prototype,
      'send',
      function (
        this: StreamableHTTPServerTransport,
        message: Parameters<StreamableHTTPServerTransport['send']>[0],
        options?: Parameters<StreamableHTTPServerTransport['send']>[1],
      ): ReturnType<StreamableHTTPServerTransport['send']> {
        if ('method' in message && message.method === 'notifications/message') {
          attempts++
          return Promise.reject(new Error('notification transport failed'))
        }
        // Forward the final result through the real transport after the failed notification.
        send.mock.restore()
        return this.send(message, options)
      },
    )
    t.mock.timers.enable({ apis: ['setInterval'] })
    const intervals = t.mock.method(globalThis, 'setInterval')
    const cleared = t.mock.method(globalThis, 'clearInterval')
    try {
      const call = client.callTool({ name: 'run_shell', arguments: { command: 'silent' } })
      await ready
      t.mock.timers.tick(30_000)
      // Let the rejected transport send reach the keepalive's rejection handler.
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(attempts, 1)
      const timer = intervals.mock.calls.find((entry) => entry.arguments[1] === 30_000)?.result
      assert.ok(timer)
      assert.ok(cleared.mock.calls.some((entry) => entry.arguments[0] === timer))
      t.mock.timers.tick(300_000)
      assert.equal(attempts, 1, 'failed notification transport must not be retried forever')
      finish('command completed')
      assert.deepEqual(await call, { content: [{ type: 'text', text: 'command completed' }] })
    } finally {
      finish('cleanup')
      t.mock.timers.reset()
      await client.close()
    }
  })

  it('stops keepalives immediately when the owning turn is cancelled', async (t) => {
    setPermissionGateForTests(() => Promise.resolve(true))
    let started = (): void => {}
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    let finish = (): void => {}
    const result = new Promise<string>((resolve) => {
      finish = (): void => {
        resolve('finished')
      }
    })
    const registry = testRegistry([])
    registry.register({
      name: 'run_shell',
      description: 'A tool slow to settle after cancellation',
      parameters: z.object({ command: z.string() }),
      execute: () => {
        started()
        return result
      },
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-cancel-keepalive',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-cancel-keepalive', '/worktrees/cancel'))
    const turn = new AbortController()
    bridge.setTurnSignal(turn.signal)
    for (const init of initialized()) await rpc(bridge, init)
    t.mock.timers.enable({ apis: ['setInterval'] })
    const intervals = t.mock.method(globalThis, 'setInterval')
    const cleared = t.mock.method(globalThis, 'clearInterval')
    try {
      const call = rpc(bridge, SHELL_CALL)
      await ready
      turn.abort()
      const timer = intervals.mock.calls.find((entry) => entry.arguments[1] === 30_000)?.result
      assert.ok(timer)
      assert.ok(cleared.mock.calls.some((entry) => entry.arguments[0] === timer))
      t.mock.timers.tick(300_000)
      finish()
      assert.equal(contentText(await call), 'finished')
    } finally {
      finish()
      t.mock.timers.reset()
    }
  })

  it(
    'wakes an answered parked approval and consumes it once on an exact retry',
    { timeout: 5_000 },
    async () => {
      const executed: string[] = []
      const gate = promptingGate()
      const owner = new AbortController()
      const resumed = deferredSignal()
      const threadId = 'approval-auto-resume'
      let wakes = 0
      bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
        threadId,
      })
      assert.ok(bridge)
      const currentBridge = bridge
      const bind = (): void => {
        runWithActiveRunIdentity(threadId, () => {
          setActiveRunTurnTreeId(asTurnTreeId('tree-approval'))
          currentBridge.setExecutionContext(worktreeContext(threadId, '/worktrees/approval'))
        })
      }
      bind()
      currentBridge.setTurnSignal(owner.signal)
      setAcpToolCompletionHandler(async (completion, prompt) => {
        try {
          wakes++
          assert.equal(completion.turnTreeId, 'tree-approval')
          assert.ok(completion.alreadyObserved)
          assert.equal(completion.alreadyObserved(), false)
          assert.match(prompt, /Retry this exact tool call once/)
          assert.ok(prompt.includes(JSON.stringify(SHELL_CALL.params.arguments)))
          bind()
          currentBridge.setTurnSignal(new AbortController().signal)
          assert.equal(
            contentText(await rpc(currentBridge, SHELL_CALL)),
            'ran git worktree list --porcelain',
          )
          assert.equal(completion.alreadyObserved(), true)
          resumed.resolve()
          return 'completed'
        } catch (error) {
          resumed.reject(error)
          throw error
        }
      })
      for (const init of initialized()) await rpc(currentBridge, init)
      const started = gate.started()
      const pending = rpc(currentBridge, SHELL_CALL)
      await started
      owner.abort(new AcpTurnEnded('completed'))
      currentBridge.setExecutionContext(null)
      currentBridge.setTurnSignal(null)
      assert.match(contentText(await pending) ?? '', /Approval is still pending/)
      assert.equal(wakes, 0)
      gate.release({ approved: true, remember: false, resolution: 'user' })
      await resumed.promise
      assert.equal(wakes, 1)
      assert.equal(gate.handlerCalls(), 1)
      assert.deepEqual(executed, ['run_shell:git worktree list --porcelain'])
    },
  )

  it(
    'does not wake the agent when the user rejects a parked approval',
    { timeout: 5_000 },
    async () => {
      const executed: string[] = []
      const gate = promptingGate()
      const owner = new AbortController()
      const threadId = 'approval-rejected-no-resume'
      let wakes = 0
      bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
        threadId,
      })
      assert.ok(bridge)
      const currentBridge = bridge
      const bind = (): void => {
        runWithActiveRunIdentity(threadId, () => {
          setActiveRunTurnTreeId(asTurnTreeId('tree-approval-rejected'))
          currentBridge.setExecutionContext(worktreeContext(threadId, '/worktrees/rejected'))
        })
      }
      bind()
      currentBridge.setTurnSignal(owner.signal)
      setAcpToolCompletionHandler(() => {
        wakes++
        return Promise.resolve('completed')
      })
      for (const init of initialized()) await rpc(currentBridge, init)
      const started = gate.started()
      const pending = rpc(currentBridge, SHELL_CALL)
      await started
      owner.abort(new AcpTurnEnded('completed'))
      currentBridge.setExecutionContext(null)
      currentBridge.setTurnSignal(null)
      assert.match(contentText(await pending) ?? '', /Approval is still pending/)

      gate.release({ approved: false, remember: false, resolution: 'user' })
      // Let the settled answer reach the bridge's resume handler.
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(wakes, 0, 'a rejection must not start a machine turn')

      // The agent's own retry in the same task still gets the refusal, without a new prompt.
      bind()
      currentBridge.setTurnSignal(new AbortController().signal)
      assert.match(contentText(await rpc(currentBridge, SHELL_CALL)) ?? '', /rejected/)
      assert.equal(gate.handlerCalls(), 1)
      assert.deepEqual(executed, [])
    },
  )

  for (const ending of ['completed', 'stopped', 'send-now', 'connected', 'queued-stop'] as const) {
    it(
      `tracks late result recovery across the owning turn boundary: ${ending}`,
      { timeout: 5_000 },
      async () => {
        const previousRoot = process.env['COPSE_WORKSPACE_DIR']
        const root = mkdtempSync(join(tmpdir(), 'copse-late-tool-'))
        process.env['COPSE_WORKSPACE_DIR'] = root
        const started = deferredSignal()
        const finish = deferredSignal()
        const recovered = deferredSignal()
        let executions = 0
        let wakes = 0
        const gate = promptingGate()
        const registry = new ToolRegistry()
        registry.register({
          name: 'run_shell',
          description: 'An already-authorized action that cannot undo its side effect',
          parameters: z.object({ command: z.string() }),
          execute: async () => {
            executions++
            started.resolve()
            await finish.promise
            return 'Created https://github.com/example/repo/pull/123'
          },
        })
        const owner = new AbortController()
        const threadId = 'late-result'
        setAcpToolCompletionHandler(async (completion, prompt) => {
          try {
            wakes++
            assert.equal(completion.turnTreeId, 'tree-late')
            assert.equal(completion.owner.threadId, threadId)
            assert.match(prompt, /action already ran; do not repeat it/)
            assert.match(prompt, /pull\/123/)
            const events = await readDecisionLog('project-1')
            assert.ok(
              events.some(
                (event) =>
                  event.kind === 'bridge-result' &&
                  event.bridgeExecutionId === completion.operationId,
              ),
              'the result must be durable before dispatch',
            )
            const alreadyObserved = completion.alreadyObserved
            assert.ok(alreadyObserved)
            assert.equal(alreadyObserved(), false)
            if (ending === 'queued-stop') {
              // The dispatcher waits for the active turn before claiming this
              // wake. Stop during that wait must revoke the queued continuation.
              owner.abort(new AcpTurnEnded('stopped'))
              assert.equal(alreadyObserved(), true)
            }
            recovered.resolve()
            return 'completed'
          } catch (error) {
            recovered.reject(error)
            throw error
          }
        })
        try {
          bridge = await startAcpNativeBridge(registry, new AbortController().signal, { threadId })
          assert.ok(bridge)
          runWithActiveRunIdentity(threadId, () => {
            setActiveRunTurnTreeId(asTurnTreeId('tree-late'))
            bridge?.setExecutionContext(worktreeContext(threadId, '/worktrees/late'))
          })
          bridge.setTurnSignal(owner.signal)
          for (const init of initialized()) await rpc(bridge, init)
          const approvalStarted = gate.started()
          const pending = rpc(bridge, SHELL_CALL)
          await approvalStarted
          gate.release({ approved: true, remember: false, resolution: 'user' })
          await started.promise
          if (ending === 'queued-stop') {
            await rpc(bridge, {
              jsonrpc: '2.0',
              method: 'notifications/cancelled',
              params: { requestId: SHELL_CALL.id, reason: 'client detached' },
            })
          } else if (ending !== 'connected') {
            owner.abort(new AcpTurnEnded(ending))
            bridge.setExecutionContext(null)
            bridge.setTurnSignal(null)
          }
          finish.resolve()
          await pending
          if (ending === 'completed' || ending === 'queued-stop') await recovered.promise
          assert.equal(executions, 1)
          assert.equal(wakes, ending === 'completed' || ending === 'queued-stop' ? 1 : 0)
        } finally {
          finish.resolve()
          await bridge?.close()
          setAcpToolCompletionHandler(null)
          // The late result's decision-log writes may still be queued; removing
          // the root under them fails with ENOTEMPTY on macOS (#4539).
          await drainWriteQueue()
          if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
          else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
          rmSync(root, { recursive: true, force: true })
        }
      },
    )
  }

  it('keeps a live HTTP approval when its turn completes before the client disconnects', async () => {
    const executed: string[] = []
    const gate = promptingGate()
    const owner = new AbortController()
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId: 'bridge-turn-complete',
    })
    assert.ok(bridge)
    const context = worktreeContext('bridge-turn-complete', '/worktrees/bridge-turn-complete')
    bridge.setExecutionContext(context)
    bridge.setTurnSignal(owner.signal)
    for (const init of initialized()) await rpc(bridge, init)
    const started = gate.started()
    const pending = rpc(bridge, SHELL_CALL)
    await started

    owner.abort(new AcpTurnEnded('completed'))
    bridge.setExecutionContext(null)
    bridge.setTurnSignal(null)
    const detached = await pending
    assert.equal(rpcResult(detached)['isError'], true)
    assert.match(contentText(detached) ?? '', /Approval is still pending/)
    assert.equal(gate.handlerSignal()?.aborted, false)
    assert.equal(parkedApprovalCount(), 1)
    assert.deepEqual(executed, [])

    gate.release({ approved: true, remember: false, resolution: 'user' })
    await Promise.resolve()
    assert.deepEqual(executed, [], 'a late answer must not resume the old HTTP caller')
    assert.equal(
      rpcResult(await rpc(bridge, SHELL_CALL))['isError'],
      true,
      'the expired context stays unusable',
    )

    bridge.setExecutionContext(context)
    bridge.setTurnSignal(new AbortController().signal)
    assert.equal(contentText(await rpc(bridge, SHELL_CALL)), 'ran git worktree list --porcelain')
    assert.equal(gate.handlerCalls(), 1, 'the exact retry reuses the decision once')
    assert.deepEqual(executed, ['run_shell:git worktree list --porcelain'])
  })

  for (const reason of ['stopped', 'failed', 'idle-timeout', 'session-closed'] as const) {
    for (const answered of [false, true]) {
      it(
        `revokes a ${answered ? 'saved answer' : 'parked prompt'} when an abandoned call's turn ends as ${reason}`,
        { timeout: 5_000 },
        async () => {
          const executed: string[] = []
          const gate = promptingGate()
          const owner = new AbortController()
          const threadId = 'bridge-abandoned-terminal'
          bridge = await startAcpNativeBridge(
            testRegistry(executed),
            new AbortController().signal,
            {
              threadId,
            },
          )
          assert.ok(bridge)
          bridge.setExecutionContext(worktreeContext(threadId, '/worktrees/abandoned-terminal'))
          bridge.setTurnSignal(owner.signal)
          for (const init of initialized()) await rpc(bridge, init)
          const started = gate.started()
          const pending = rpc(bridge, SHELL_CALL)
          await started
          await rpc(bridge, {
            jsonrpc: '2.0',
            method: 'notifications/cancelled',
            params: { requestId: SHELL_CALL.id, reason: 'client gave up' },
          })
          assert.match(contentText(await pending) ?? '', /Approval is still pending/)
          assert.equal(parkedApprovalCount(), 1)
          if (answered) {
            gate.release({ approved: true, remember: false, resolution: 'user' })
            await Promise.resolve()
          }
          owner.abort(new AcpTurnEnded(reason))
          assert.equal(parkedApprovalCount(), 0)
          if (!answered) assert.equal(gate.handlerSignal()?.aborted, true)

          // Even a late response to the old prompt cannot authorize the next turn.
          gate.release({ approved: true, remember: false, resolution: 'user' })
          await Promise.resolve()
          bridge.setTurnSignal(new AbortController().signal)
          const nextStarted = gate.started()
          const retry = rpc(bridge, SHELL_CALL)
          await nextStarted
          assert.equal(gate.handlerCalls(), 2)
          gate.release({ approved: false, remember: false, resolution: 'user' })
          await retry
          assert.deepEqual(executed, [])
        },
      )
    }
  }

  for (const answered of [false, true]) {
    it(
      `keeps a ${answered ? 'saved answer' : 'parked prompt'} for the same task when send-now ends an abandoned call's turn`,
      { timeout: 5_000 },
      async () => {
        const executed: string[] = []
        const gate = promptingGate()
        const owner = new AbortController()
        const threadId = 'bridge-abandoned-send-now'
        bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
          threadId,
        })
        assert.ok(bridge)
        bridge.setExecutionContext(worktreeContext(threadId, '/worktrees/abandoned-send-now'))
        bridge.setTurnSignal(owner.signal)
        for (const init of initialized()) await rpc(bridge, init)
        const started = gate.started()
        const pending = rpc(bridge, SHELL_CALL)
        await started
        await rpc(bridge, {
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: SHELL_CALL.id, reason: 'client gave up' },
        })
        assert.match(contentText(await pending) ?? '', /Approval is still pending/)
        assert.equal(parkedApprovalCount(), 1)
        if (answered) {
          gate.release({ approved: true, remember: false, resolution: 'user' })
          await Promise.resolve()
        }
        // Send-now interrupts the turn but is not a revocation (hooks plan decision 4).
        owner.abort(new AcpTurnEnded('send-now'))
        if (!answered) {
          assert.equal(parkedApprovalCount(), 1)
          assert.equal(gate.handlerSignal()?.aborted, false)
          gate.release({ approved: true, remember: false, resolution: 'user' })
          await Promise.resolve()
        }

        bridge.setTurnSignal(new AbortController().signal)
        assert.equal(
          contentText(await rpc(bridge, SHELL_CALL)),
          'ran git worktree list --porcelain',
        )
        assert.equal(gate.handlerCalls(), 1, 'the same-task retry reuses the decision once')
        assert.deepEqual(executed, ['run_shell:git worktree list --porcelain'])
      },
    )
  }

  for (const boundary of ['session-abort', 'bridge-close'] as const) {
    it(`revokes detached approval authority on ${boundary}`, { timeout: 5_000 }, async () => {
      const gate = promptingGate()
      const owner = new AbortController()
      const session = new AbortController()
      bridge = await startAcpNativeBridge(testRegistry([]), session.signal, {
        threadId: 'bridge-close-approval',
      })
      assert.ok(bridge)
      bridge.setExecutionContext(worktreeContext('bridge-close-approval', '/worktrees/close'))
      bridge.setTurnSignal(owner.signal)
      for (const init of initialized()) await rpc(bridge, init)
      const started = gate.started()
      const pending = rpc(bridge, SHELL_CALL)
      await started
      owner.abort(new AcpTurnEnded('completed'))
      await pending
      assert.equal(parkedApprovalCount(), 1)
      bridge.setTurnSignal(null)
      if (boundary === 'session-abort') session.abort()
      else await bridge.close()
      assert.equal(parkedApprovalCount(), 0)
      assert.equal(gate.handlerSignal()?.aborted, true)
    })
  }

  it(
    'leaves a later native approval alone when an idle ACP bridge closes',
    { timeout: 5_000 },
    async () => {
      const gate = promptingGate()
      const threadId = 'bridge-retired-native'
      bridge = await startAcpNativeBridge(testRegistry([]), new AbortController().signal, {
        threadId,
      })
      assert.ok(bridge)
      const native = runWithActiveRunIdentity(threadId, () =>
        requestApproval({ title: 'Native operation', body: 'Unrelated to ACP', type: 'shell' }),
      )
      assert.equal(gate.handlerCalls(), 1)
      const nativeSignal = gate.handlerSignal()
      assert.ok(nativeSignal)
      await bridge.close()
      assert.equal(nativeSignal.aborted, false)
      gate.release({ approved: true, remember: false, resolution: 'user' })
      assert.equal((await native).approved, true)
    },
  )

  it('binds replay consent to the execution root', { timeout: 5_000 }, async () => {
    const executed: string[] = []
    const gate = promptingGate()
    const owner = new AbortController()
    const threadId = 'bridge-replay-root'
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId,
    })
    assert.ok(bridge)
    const original = worktreeContext(threadId, '/worktrees/original')
    bridge.setExecutionContext(original)
    bridge.setTurnSignal(owner.signal)
    for (const init of initialized()) await rpc(bridge, init)
    const started = gate.started()
    const pending = rpc(bridge, SHELL_CALL)
    await started
    owner.abort(new AcpTurnEnded('completed'))
    await pending
    gate.release({ approved: true, remember: false, resolution: 'user' })
    await Promise.resolve()

    bridge.setExecutionContext(worktreeContext(threadId, '/worktrees/different'))
    bridge.setTurnSignal(new AbortController().signal)
    const nextStarted = gate.started()
    const changedRoot = rpc(bridge, SHELL_CALL)
    await nextStarted
    assert.equal(gate.handlerCalls(), 2)
    gate.release({ approved: false, remember: false, resolution: 'user' })
    await changedRoot
    assert.deepEqual(executed, [])

    bridge.setExecutionContext(original)
    assert.equal(contentText(await rpc(bridge, SHELL_CALL)), 'ran git worktree list --porcelain')
    assert.equal(gate.handlerCalls(), 2)
    assert.deepEqual(executed, ['run_shell:git worktree list --porcelain'])
  })

  it('parks the approval when the client drops the HTTP call, and replays it to the retry', async () => {
    const executed: string[] = []
    const gate = promptingGate()
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId: 'bridge-abandon',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-abandon', '/worktrees/bridge-abandon'))
    for (const init of initialized()) await rpc(bridge, init)

    // The agent's client gives up on the call (Codex does so after ~300 s)
    // while the user has not yet answered the prompt.
    const client = new AbortController()
    const started = gate.started()
    const abandoned = fetch(bridge.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify(SHELL_CALL),
      signal: client.signal,
    })
    await started
    client.abort()
    await assert.rejects(abandoned)
    // Let the server observe the closed socket.
    await new Promise((resolve) => setTimeout(resolve, 50))

    assert.equal(gate.handlerSignal()?.aborted, false, 'the prompt must stay open')
    assert.equal(parkedApprovalCount(), 1)
    assert.deepEqual(executed, [], 'nothing ran: nobody was listening for the result')

    // The user answers minutes later; the agent retries the same command.
    gate.release({ approved: true, remember: false, resolution: 'user' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const retry = await rpc(bridge, SHELL_CALL)
    assert.equal(contentText(retry), 'ran git worktree list --porcelain')
    assert.deepEqual(executed, ['run_shell:git worktree list --porcelain'])
    assert.equal(gate.handlerCalls(), 1, 'the retry must not prompt again')
  })

  it('tells the agent the approval is still pending when it cancels the call over MCP', async () => {
    const executed: string[] = []
    const gate = promptingGate()
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId: 'bridge-cancel',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-cancel', '/worktrees/bridge-cancel'))
    for (const init of initialized()) await rpc(bridge, init)

    const started = gate.started()
    const call = rpc(bridge, SHELL_CALL)
    await started
    // Stateless transport: the cancellation arrives on its own POST, so it
    // reaches a different server instance than the call it names.
    await rpc(bridge, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: SHELL_CALL.id, reason: 'timed out' },
    })

    const response = await call
    assert.equal(expectRecord(rpcResult(response))['isError'], true)
    assert.match(contentText(response) ?? '', /Approval is still pending/)
    assert.match(contentText(response) ?? '', /Retry the exact same call/)
    assert.equal(gate.handlerSignal()?.aborted, false)
    assert.deepEqual(executed, [])

    gate.release({ approved: false, remember: false, resolution: 'user' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const retry = await rpc(bridge, SHELL_CALL)
    assert.equal(contentText(retry), 'User rejected the run_shell tool call.')
    assert.deepEqual(executed, [])
    assert.equal(gate.handlerCalls(), 1)
  })

  it('serves only curated tools and executes through the registry gate', async () => {
    const executed: string[] = []
    const permissionChecks: string[] = []
    setPermissionGateForTests((check) => {
      permissionChecks.push(check.toolName)
      return Promise.resolve(true)
    })
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge, 'bridge should start when a bridgeable tool is registered')
    bridge.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))

    for (const init of initialized()) await rpc(bridge, init)
    const list = await rpc(bridge, LIST_TOOLS)
    const tools = recordArrayOrEmpty(rpcResult(list)['tools'])
    assert.deepEqual(
      tools.map((tool) => tool['name']),
      ['staged_diffs', 'run_shell'],
    )
    // Schemas must be draft 2020-12, not the openapi-3.0 flavor: the agent
    // forwards them to the Anthropic API, which 400s on `nullable` / boolean
    // `exclusiveMinimum` (regression: "tools.N.custom.input_schema is invalid").
    const schemaJson = JSON.stringify(tools[0]?.['inputSchema'])
    assert.doesNotMatch(schemaJson, /"nullable"/)
    assert.doesNotMatch(schemaJson, /"exclusiveMinimum":\s*true/)

    const call = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'staged_diffs', arguments: {} },
    })
    assert.equal(contentText(call), 'no pending diffs')
    assert.deepEqual(executed, ['staged_diffs'])

    const shellCall = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'run_shell', arguments: { command: 'npm test' } },
    })
    assert.equal(contentText(shellCall), 'ran npm test')
    assert.deepEqual(executed, ['staged_diffs', 'run_shell:npm test'])
    assert.deepEqual(permissionChecks, ['staged_diffs', 'run_shell'])
  })

  it('mediates connected MCP tools through the registry permission gate', async () => {
    let executed = false
    const registry = testRegistry([])
    registry.register({
      name: 'mcp__mail__list_messages',
      description: 'List messages through the connected mail server',
      parameters: z.object({}),
      execute: () => {
        executed = true
        return Promise.resolve('message list')
      },
    })
    const permissionId = registerMcpToolPermissionTarget({
      serverName: 'mail',
      toolName: 'list_messages',
      origin: 'user',
    })
    await setSetting('toolPermissionOverrides', { [permissionId]: 'block' })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-mcp-policy',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-mcp-policy', '/worktrees/bridge-mcp-policy'))

    for (const init of initialized()) await rpc(bridge, init)
    const listed = await rpc(bridge, LIST_TOOLS)
    assert.ok(
      recordArrayOrEmpty(rpcResult(listed)['tools']).some(
        (tool) => tool['name'] === 'mcp__mail__list_messages',
      ),
    )
    assert.ok(bridgedNativeToolsOffered().includes('mcp__mail__list_messages'))

    const denied = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'mcp__mail__list_messages', arguments: {} },
    })
    assert.equal(
      contentText(denied),
      'Tool mcp__mail__list_messages blocked: it is set to Block in tool permission settings. It did not run. The user did not reject this call.',
    )
    assert.equal(executed, false, 'a denied bridged MCP call must not reach its handler')
  })

  it('attributes successful bridged writes to the current turn', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const registry = testRegistry([])
    registry.register({
      name: 'write_file',
      description: 'Write a workspace file',
      parameters: z.object({ path: z.string(), content: z.string() }),
      execute: () => Promise.resolve('written'),
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))
    const writes: string[] = []
    bridge.setWorkspaceWriteObserver((path) => writes.push(path))
    for (const init of initialized()) await rpc(bridge, init)

    const call = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'write_file',
        arguments: { path: 'index.html', content: '<h1>Cupcakes</h1>' },
      },
    })

    assert.equal(contentText(call), 'written')
    assert.deepEqual(writes, ['index.html'])
  })

  it('forwards tool images as MCP image content, not just the manifest text', async () => {
    // video_frames returns stills alongside its manifest. Dropping them would
    // hand the agent text that says "frames follow" with nothing after it.
    setPermissionGateForTests(() => Promise.resolve(true))
    const registry = testRegistry([])
    registry.register({
      name: 'video_frames',
      description: 'Read a video as stills',
      parameters: z.object({}),
      execute: () =>
        Promise.resolve({
          result: 'Frames follow as images, in order:',
          images: [
            { dataUrl: 'data:image/jpeg;base64,AAAA', name: 'frame-0.000s.jpg' },
            { dataUrl: 'not-a-data-url', name: 'broken.jpg' },
          ],
        }),
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))
    for (const init of initialized()) await rpc(bridge, init)

    const call = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'video_frames', arguments: {} },
    })
    const content = recordArrayOrEmpty(rpcResult(call)['content'])
    assert.deepEqual(
      content.map((block) => block['type']),
      // The malformed data URL is skipped rather than forwarded broken.
      ['text', 'image'],
    )
    assert.equal(at(content, 0)['text'], 'Frames follow as images, in order:')
    assert.equal(at(content, 1)['data'], 'AAAA')
    assert.equal(at(content, 1)['mimeType'], 'image/jpeg')
  })

  it('binds the turn context so bridged tools resolve the worktree, not the shared checkout', async () => {
    // The bridge's MCP handlers are a separate async chain from the ACP turn, so
    // without an explicit rebind `getAgentExecutionRoot()` falls back to the
    // shared checkout while the turn itself runs in the thread's worktree, and
    // `requireThreadExecutionOwner()` throws for any tool that keeps run-scoped
    // state (read_archive). The turn's already-resolved context is set around
    // each prompt (#1439); between turns every bridged call is rejected.
    setPermissionGateForTests(() => Promise.resolve(true))
    const seen: { root: string | null; owner: ThreadExecutionOwner | string }[] = []
    const registry = testRegistry([])
    registry.register({
      name: 'read_archive',
      description: 'Unpack an archive',
      parameters: z.object({}),
      execute: () => {
        try {
          seen.push({ root: getAgentExecutionRoot(), owner: requireThreadExecutionOwner() })
        } catch (err) {
          seen.push({
            root: getAgentExecutionRoot(),
            owner: err instanceof Error ? err.message : String(err),
          })
        }
        return Promise.resolve('unpacked')
      },
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-thread',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-thread', '/worktrees/bridge-thread'))
    for (const init of initialized()) await rpc(bridge, init)

    const call = (id: number): unknown => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'read_archive', arguments: {} },
    })
    const inTurn = await rpc(bridge, call(2))
    assert.equal(contentText(inTurn), 'unpacked')
    assert.deepEqual(seen, [
      {
        root: '/worktrees/bridge-thread',
        owner: { projectId: 'project-1', threadId: 'bridge-thread' },
      },
    ])

    // Turn over: the context is cleared, and a straggling call must be rejected
    // outright — not run against a guessed thread or a fallback root.
    bridge.setExecutionContext(null)
    const betweenTurns = await rpc(bridge, call(3))
    assert.equal(rpcResult(betweenTurns)['isError'], true)
    assert.match(contentText(betweenTurns) ?? '', /after its agent turn ended/)
    assert.equal(seen.length, 1, 'the straggling call must never reach the tool')
  })

  it('rebinds the human epoch across HTTP and clears it when a pooled bridge changes turns', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const seen: (string | null)[] = []
    const registry = testRegistry([])
    registry.register({
      name: 'run_background',
      description: 'Read the background completion epoch',
      parameters: z.object({}),
      execute: () => {
        seen.push(getActiveRunTurnTreeId())
        return 'inspected'
      },
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'epoch-thread',
    })
    assert.ok(bridge)
    const currentBridge = bridge
    const bindTurn = (epoch: string | null, threadId = 'epoch-thread'): void => {
      runWithActiveRunIdentity(threadId, () => {
        if (epoch !== null) setActiveRunTurnTreeId(asTurnTreeId(epoch))
        currentBridge.setExecutionContext(worktreeContext('epoch-thread', process.cwd()))
        // Ending the originating run must not mutate the bridge's snapshot.
        clearActiveRunThread(threadId)
      })
    }
    const call = (id: number): unknown => ({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'run_background', arguments: {} },
    })
    for (const init of initialized()) await rpc(currentBridge, init)
    bindTurn('human-epoch-1')
    await rpc(currentBridge, call(2))
    currentBridge.setExecutionContext(null)
    const betweenTurns = await rpc(currentBridge, call(3))
    assert.equal(rpcResult(betweenTurns)['isError'], true)
    bindTurn('human-epoch-2')
    await rpc(currentBridge, call(4))
    bindTurn(null)
    await rpc(currentBridge, call(5))
    bindTurn('another-thread-epoch', 'another-thread')
    await rpc(currentBridge, call(6))
    assert.deepEqual(seen, ['human-epoch-1', 'human-epoch-2', null, null])
  })

  it('launches the real background tool over MCP and wakes on the originating human epoch', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const root = mkdtempSync(join(process.cwd(), '.tmp/copse-bridge-background-'))
    const releaseGate = `.tmp/${basename(root)}/release`
    const supervisor = new TaskSupervisor({
      store: new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: root }),
    })
    const dispose = installBackgroundProcessSupervisor(supervisor)
    const wakes: BackgroundCompletionWakeRequest[] = []
    setBackgroundCompletionWakeHandler(async (request) => {
      wakes.push(request)
      return 'completed'
    })
    try {
      await supervisor.start()
      const registry = new ToolRegistry()
      registry.register(runBackgroundTool)
      // This bridge has an isolated host, so give its process fence the live
      // fixture owner instead of consulting the developer's stored chats.
      bridge = await runWithThreadResourceStateLookup(
        async (owner) =>
          owner.projectId === 'project-1' && owner.threadId === 'background-thread'
            ? { id: owner.threadId }
            : null,
        () =>
          startAcpNativeBridge(registry, new AbortController().signal, {
            threadId: 'background-thread',
          }),
      )
      assert.ok(bridge)
      const currentBridge = bridge
      runWithActiveRunIdentity('background-thread', () => {
        setActiveRunTurnTreeId(asTurnTreeId('background-human-epoch'))
        currentBridge.setExecutionContext(worktreeContext('background-thread', process.cwd()))
      })
      for (const init of initialized()) await rpc(currentBridge, init)
      const result = await rpc(currentBridge, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'run_background',
          arguments: {
            action: 'start',
            command: `node -e "const fs = require('node:fs'); const timer = setInterval(() => { if (fs.existsSync('${releaseGate}')) clearInterval(timer) }, 20)"`,
            wake_on_completion: true,
            timeout_ms: 10_000,
          },
        },
      })
      assert.match(contentText(result) ?? '', /Completion wake is armed/)
      assert.equal(
        hasBackgroundCompletionWake({ projectId: 'project-1', threadId: 'background-thread' }),
        true,
      )
      // Release the real child only after the foreground turn has ended.
      currentBridge.setExecutionContext(null)
      writeFileSync(join(root, 'release'), '')
      const deadline = Date.now() + 5_000
      while (wakes.length === 0 && Date.now() < deadline) await delay(20)
      assert.equal(wakes.length, 1)
      assert.equal(
        hasBackgroundCompletionWake({ projectId: 'project-1', threadId: 'background-thread' }),
        false,
      )
      const wake = at(wakes, 0)
      assert.equal(wake.turnTreeId, 'background-human-epoch')
      assert.deepEqual(wake.owner, { projectId: 'project-1', threadId: 'background-thread' })
      assert.equal(wake.exitCode, 0)
      assert.equal(wake.timedOut, false)
      const task = supervisor
        .list('project-1')
        .find((item) => item.processHandleId === wake.operationId)
      assert.equal(task?.state, 'completed')
    } finally {
      stopAllBackgroundProcesses()
      setBackgroundCompletionWakeHandler(null)
      await supervisor.shutdown()
      dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rebinds inline explainer publication across the bridge HTTP boundary', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const registry = testRegistry([])
    registry.register({
      name: 'mcp__copse-canvas__render_explainer',
      description: 'Publish a captioned animation',
      parameters: z.object({}),
      execute: () =>
        Promise.resolve(String(queueInlineCanvasReference('explainer-thread', 'Example'))),
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'explainer-thread',
    })
    assert.ok(bridge)
    const currentBridge = bridge
    const chunks: StreamChunk[] = []
    const finish = runWithInlineCanvas(
      'explainer-thread',
      { emit: (_id, chunk) => chunks.push(chunk) },
      (host) => {
        currentBridge.setExecutionContext(worktreeContext('explainer-thread', '/worktrees/example'))
        return (): void => {
          host.emit('explainer-thread', { type: 'done' })
        }
      },
    )
    for (const init of initialized()) await rpc(currentBridge, init)
    const result = await rpc(currentBridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'mcp__copse-canvas__render_explainer', arguments: {} },
    })
    assert.equal(contentText(result), 'true')
    finish()
    assert.deepEqual(chunks[0], { type: 'canvas_artefact', artefact: { title: 'Example' } })
    currentBridge.setExecutionContext(null)
  })

  it('rejects a bridged call dispatched with no bound execution context', async () => {
    // The turn's inner finally nulls the bridge context before the caller's
    // outer finally aborts straggling bridged calls, so a call can land in that
    // gap. It must fail with an explicit error, not execute against the shared
    // checkout via getAgentExecutionRoot()'s workspace fallback (#1439).
    setPermissionGateForTests(() => Promise.resolve(true))
    const executed: string[] = []
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId: 'bridge-thread',
    })
    assert.ok(bridge)
    for (const init of initialized()) await rpc(bridge, init)

    const straggler = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_shell', arguments: { command: 'echo wrong-tree' } },
    })
    assert.equal(rpcResult(straggler)['isError'], true)
    assert.match(
      contentText(straggler) ?? '',
      /after its agent turn ended.*no thread execution context is bound/s,
    )
    assert.deepEqual(executed, [], 'an unbound call must never reach the registry')

    // Listing stays available between turns: agents enumerate tools at session
    // setup, before any turn has bound a context.
    const list = await rpc(bridge, LIST_TOOLS)
    assert.ok(recordArrayOrEmpty(rpcResult(list)['tools']).length > 0)
  })

  it('holds a call while an agent-started turn settles its binding, then runs it', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const executed: string[] = []
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId: 'bridge-thread',
    })
    assert.ok(bridge)
    for (const init of initialized()) await rpc(bridge, init)

    let settle!: (context: ThreadExecutionContext | null) => void
    bridge.setPendingExecutionContext(
      new Promise((resolve) => {
        settle = resolve
      }),
    )
    const held = rpc(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_shell', arguments: { command: 'echo held' } },
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(executed, [], 'the call must wait for the binding, not run or be rejected')

    const context = worktreeContext('bridge-thread', '/worktrees/example')
    bridge.setExecutionContext(context)
    settle(context)
    const result = await held
    assert.notEqual(rpcResult(result)['isError'], true)
    assert.deepEqual(executed, ['run_shell:echo held'])
    bridge.setExecutionContext(null)
  })

  it('rejects a held call when the agent-started turn is not approved', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const executed: string[] = []
    bridge = await startAcpNativeBridge(testRegistry(executed), new AbortController().signal, {
      threadId: 'bridge-thread',
    })
    assert.ok(bridge)
    for (const init of initialized()) await rpc(bridge, init)

    bridge.setPendingExecutionContext(Promise.resolve(null))
    const declined = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'run_shell', arguments: { command: 'echo declined' } },
    })
    assert.equal(rpcResult(declined)['isError'], true)
    assert.match(contentText(declined) ?? '', /was not approved to continue/)
    assert.deepEqual(executed, [])
  })

  it('lets a turn the agent started itself send a thread prompt', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const previousRoot = process.env['COPSE_WORKSPACE_DIR']
    const root = mkdtempSync(join(tmpdir(), 'copse-self-started-send-'))
    process.env['COPSE_WORKSPACE_DIR'] = root
    const threadId = 'self-started-sender'
    const registry = new ToolRegistry()
    registry.register(sendThreadPromptTool)
    // Records which allowance a bridged call in this turn would charge.
    const senders: ReturnType<typeof peerPromptSender>[] = []
    registry.register({
      name: 'staged_diffs',
      description: 'List pending proposed file edits',
      parameters: z.object({}),
      execute: () => {
        senders.push(peerPromptSender())
        return Promise.resolve('no pending diffs')
      },
    })
    try {
      await createThread('project-1', {
        id: 'self-started-destination',
        title: 'Destination',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: 1,
        updatedAt: 1,
      })
      await setSetting('threadSendAccess', [threadId])
      bridge = await startAcpNativeBridge(registry, new AbortController().signal, { threadId })
      assert.ok(bridge)
      const currentBridge = bridge
      // Bound as the ACP service binds a self-started turn: to the turn tree
      // of the task it resumes, which the budget claim returns.
      let binding: Promise<ThreadExecutionContext | null> | null = null
      const lease = createAgentInitiatedTurnLease<ThreadExecutionContext>({
        projectId: 'project-1',
        threadId,
        bridge: {
          setExecutionContext: (context, turnTreeId) => {
            if (!context) {
              currentBridge.setExecutionContext(null)
              return
            }
            runWithThreadExecutionContext(context, () => {
              runWithActiveRunIdentity(threadId, () => {
                if (turnTreeId !== undefined) setActiveRunTurnTreeId(asTurnTreeId(turnTreeId))
                currentBridge.setExecutionContext(context)
              })
            })
          },
          setTurnSignal: (signal) => {
            currentBridge.setTurnSignal(signal)
          },
          setPendingExecutionContext: (pending) => {
            binding = pending
            currentBridge.setPendingExecutionContext(pending)
          },
        },
        resolveContext: async () => worktreeContext(threadId, '/worktrees/self-started'),
        confirmContinue: async () => false,
        beginWriter: () => (): void => {},
        getAuthority: () => ({
          claimAgentInitiatedTurn: async (): Promise<AgentInitiatedTurnClaim> => ({
            status: 'granted',
            turnTreeId: 'tree-self-started',
            release: async (): Promise<void> => {},
          }),
        }),
      })
      lease.begin()
      const bound = (): Promise<ThreadExecutionContext | null> | null => binding
      assert.ok(await bound())
      for (const init of initialized()) await rpc(currentBridge, init)
      await rpc(currentBridge, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'staged_diffs', arguments: {} },
      })
      // Charged to the resumed task's turn tree, not the run-without-a-turn fallback.
      assert.deepEqual(senders, [
        {
          sourceThreadId: threadId,
          sourceTurnTreeId: 'tree-self-started',
          crossThreadScope: JSON.stringify([threadId, 'tree-self-started']),
        },
      ])
      const result = await rpc(currentBridge, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'send_thread_prompt',
          arguments: {
            project_id: 'project-1',
            thread_id: 'self-started-destination',
            prompt: 'The background build finished; please review it.',
          },
        },
      })
      // It reaches the desktop sender instead of being refused for lack of a user turn.
      assert.equal(contentText(result), 'Open the desktop window to send a prompt.')
      lease.end()
    } finally {
      await setSetting('threadSendAccess', [])
      await drainWriteQueue()
      if (previousRoot === undefined) delete process.env['COPSE_WORKSPACE_DIR']
      else process.env['COPSE_WORKSPACE_DIR'] = previousRoot
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps concurrent thread bridges resolving their own worktree roots', async () => {
    // Mirrors the advisor-context isolation test: two threads' bridges serving
    // overlapping calls must each see their own turn's root, never the other's.
    setPermissionGateForTests(() => Promise.resolve(true))
    const registry = testRegistry([])
    registry.register({
      name: 'read_archive',
      description: 'Report the bound execution root',
      parameters: z.object({}),
      execute: async () => {
        const context = requireThreadExecutionContext()
        // Force the two HTTP calls to overlap; a shared mutable slot read at
        // execute time (rather than bound per request) would let the later
        // request replace the earlier request's root here.
        await new Promise((resolve) => setTimeout(resolve, 10))
        return `${context.threadId}:${context.root}`
      },
    })
    const bridgeA = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'thread-a',
    })
    const bridgeB = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'thread-b',
    })
    assert.ok(bridgeA)
    assert.ok(bridgeB)
    try {
      bridgeA.setExecutionContext(worktreeContext('thread-a', '/worktrees/thread-a'))
      bridgeB.setExecutionContext(worktreeContext('thread-b', '/worktrees/thread-b'))
      for (const init of initialized()) {
        await Promise.all([rpc(bridgeA, init), rpc(bridgeB, init)])
      }
      const call = (id: number): unknown => ({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'read_archive', arguments: {} },
      })
      const [resultA, resultB] = await Promise.all([rpc(bridgeA, call(6)), rpc(bridgeB, call(7))])
      assert.equal(contentText(resultA), 'thread-a:/worktrees/thread-a')
      assert.equal(contentText(resultB), 'thread-b:/worktrees/thread-b')
    } finally {
      await Promise.all([bridgeA.close(), bridgeB.close()])
    }
  })

  it('offers ask_classifier to ACP and executes it through the registry gate', async () => {
    const permissionChecks: string[] = []
    setPermissionGateForTests((check) => {
      permissionChecks.push(check.toolName)
      return Promise.resolve(true)
    })
    const registry = testRegistry([])
    registry.register({
      name: 'ask_classifier',
      description: 'Ask a saved classifier a typed question',
      parameters: z.object({
        classifier: z.string(),
        text: z.string(),
        type: z.literal('boolean'),
        question: z.string(),
      }),
      execute: () => Promise.resolve('{"probabilityTrue":0.8}'),
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))

    for (const init of initialized()) await rpc(bridge, init)
    const listed = await rpc(bridge, LIST_TOOLS)
    const names = recordArrayOrEmpty(rpcResult(listed)['tools']).map((tool) => tool['name'])
    assert.ok(names.includes('ask_classifier'))

    const call = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'ask_classifier',
        arguments: {
          classifier: 'kev',
          text: 'app crashes',
          type: 'boolean',
          question: 'Is this a bug report?',
        },
      },
    })
    assert.equal(contentText(call), '{"probabilityTrue":0.8}')
    assert.deepEqual(permissionChecks, ['ask_classifier'])
  })

  it('offers the advisor tool when registered, so an ACP executor can consult it', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const registry = testRegistry([])
    registry.register({
      name: 'advisor',
      description: 'Consult a stronger advisor model',
      parameters: z.object({}),
      execute: () => Promise.resolve('Advice: do the smallest slice first.'),
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))

    for (const init of initialized()) await rpc(bridge, init)
    const list = await rpc(bridge, LIST_TOOLS)
    const names = recordArrayOrEmpty(rpcResult(list)['tools']).map((tool) => tool['name'])
    assert.ok(names.includes('advisor'), 'advisor should be offered when registered')

    const call = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'advisor', arguments: {} },
    })
    assert.equal(contentText(call), 'Advice: do the smallest slice first.')
  })

  it('offers enabled plugins’ declared acpTools and removes them atomically on disable', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const plugins = new PluginRegistry()
    plugins.register(
      definePlugin(
        {
          name: 'search-plugin',
          trust: 'first-party',
          stability: 'experimental',
          tools: { native: ['pack_search'], acpTools: ['pack_search'] },
        },
        { toolNames: ['pack_search'] },
      ),
    )
    setDefaultPluginRegistry(plugins)

    const registry = testRegistry([])
    registry.register({
      name: 'pack_search',
      description: 'Search through a plugin tool',
      parameters: z.object({ query: z.string() }),
      execute: ({ query }) => Promise.resolve(`result:${query}`),
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))

    for (const init of initialized()) await rpc(bridge, init)
    const listed = await rpc(bridge, LIST_TOOLS)
    assert.ok(
      recordArrayOrEmpty(rpcResult(listed)['tools']).some((tool) => tool['name'] === 'pack_search'),
    )
    assert.ok(activeBridgeToolNames().includes('pack_search'))
    assert.ok(bridgedNativeToolsOffered().includes('pack_search'))

    const call = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'pack_search', arguments: { query: 'docs' } },
    })
    assert.equal(contentText(call), 'result:docs')

    plugins.disable('search-plugin')
    const afterDisable = await rpc(bridge, LIST_TOOLS)
    assert.ok(
      !recordArrayOrEmpty(rpcResult(afterDisable)['tools']).some(
        (tool) => tool['name'] === 'pack_search',
      ),
    )
    assert.ok(!bridgedNativeToolsOffered().includes('pack_search'))
  })

  it('isolates advisor context between concurrent ACP thread bridges', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const registry = testRegistry([])
    registry.register({
      name: 'advisor',
      description: 'Report the bound executor context',
      parameters: z.object({}),
      execute: async () => {
        const context = getAdvisorContext()
        // Force the two HTTP calls to overlap; a shared mutable slot would let
        // the later request replace the earlier request's context here.
        await new Promise((resolve) => setTimeout(resolve, 10))
        const first = context?.getTranscript()[0]
        return `${context?.executorModel ?? 'missing'}:${first?.role ?? 'missing'}`
      },
    })
    const bridgeA = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    const bridgeB = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridgeA)
    assert.ok(bridgeB)
    try {
      bridgeA.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))
      bridgeB.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))
      bridgeA.setAdvisorContext({
        advisorModel: 'advisor-a',
        executorModel: 'executor-a',
        onChunk: () => {},
        getTranscript: () => [{ role: 'user', content: 'thread a' }],
      })
      bridgeB.setAdvisorContext({
        advisorModel: 'advisor-b',
        executorModel: 'executor-b',
        onChunk: () => {},
        getTranscript: () => [{ role: 'assistant', content: 'thread b' }],
      })
      for (const init of initialized()) {
        await Promise.all([rpc(bridgeA, init), rpc(bridgeB, init)])
      }
      const call = (
        id: number,
      ): {
        jsonrpc: string
        id: number
        method: string
        params: { name: string; arguments: Record<string, never> }
      } => ({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'advisor', arguments: {} },
      })
      const [resultA, resultB] = await Promise.all([rpc(bridgeA, call(6)), rpc(bridgeB, call(7))])
      assert.equal(contentText(resultA), 'executor-a:user')
      assert.equal(contentText(resultB), 'executor-b:assistant')
    } finally {
      await Promise.all([bridgeA.close(), bridgeB.close()])
    }
  })

  it('refuses tools outside the curated list even when registered', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    bridge = await startAcpNativeBridge(testRegistry([]), new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    assert.ok(!BRIDGE_TOOL_NAMES.includes('ask_user'))
    const call = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'ask_user', arguments: { question: 'Continue?' } },
    })
    const result = rpcResult(call)
    assert.equal(result['isError'], true)
    assert.match(contentText(call) ?? '', /not offered/)
  })

  it('offers propose_thread to ACP agents when it is registered', async () => {
    const registry = testRegistry([])
    registry.register({
      name: 'propose_thread',
      description: 'Offer a separate thread for the user to start',
      parameters: z.object({
        title: z.string(),
        summary: z.string(),
        prompt: z.string(),
      }),
      execute: () => Promise.resolve('Offered to the user.'),
    })
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)

    const listed = await rpc(bridge, LIST_TOOLS)
    const tools = recordArrayOrEmpty(rpcResult(listed)['tools'])
    assert.ok(tools.some((tool) => tool['name'] === 'propose_thread'))
  })

  it('finds one saved host through an authenticated local ACP turn without exposing its target', async () => {
    const original = storageGet('projects')
    const originalHosts = getSetting<SshWorkspaceHost[]>('sshWorkspaceHosts', [])
    storageSet('projects', [{ id: 'project-1', name: 'Local project', path: '/project/checkout' }])
    await setSetting('sshWorkspaceHosts', [
      {
        id: 'validation-host',
        label: 'Build Mac',
        host: 'synthetic.internal',
        user: 'private-user',
      },
      { id: 'other-host', label: 'Other saved machine', host: 'other.internal' },
    ])
    try {
      setPermissionGateForTests(() => Promise.resolve(true))
      const registry = testRegistry([])
      registry.register(savedMachineTool)
      bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
        threadId: 'bridge-test',
        projectId: 'project-1',
      })
      assert.ok(bridge)
      bridge.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))
      for (const init of initialized()) await rpc(bridge, init)
      const listed = await rpc(bridge, LIST_TOOLS)
      assert.ok(
        recordArrayOrEmpty(rpcResult(listed)['tools']).some(
          (tool) => tool['name'] === SAVED_MACHINE_LOOKUP,
        ),
      )
      const result = await rpc(bridge, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: SAVED_MACHINE_LOOKUP, arguments: { name: 'Build Mac' } },
      })
      assert.notEqual(rpcResult(result)['isError'], true)
      const resultText = contentText(result) ?? ''
      assert.match(resultText, /"saved_host_id":"validation-host"/)
      assert.match(resultText, /"connection":"not_connected"/)
      assert.doesNotMatch(resultText, /synthetic\.internal|private-user|other-host/)
    } finally {
      storageSet('projects', original)
      await setSetting('sshWorkspaceHosts', originalHosts)
    }
  })

  it('offers compatible registered tools through the ACP bridge', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    const registry = testRegistry([])
    registry.register(preflightWorktreeTool)
    registry.register(prepareWorktreeTool)
    registry.register(suggestModelTool)
    registry.register(browserShowTool)
    bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    bridge.setExecutionContext(worktreeContext('bridge-test', '/worktrees/bridge-test'))

    for (const init of initialized()) await rpc(bridge, init)
    const listed = await rpc(bridge, LIST_TOOLS)
    const names = recordArrayOrEmpty(rpcResult(listed)['tools']).map((tool) => tool['name'])
    assert.ok(names.includes('preflight_worktree'))
    assert.ok(names.includes('prepare_worktree'))
    assert.ok(bridge.toolNames.includes('prepare_worktree'))
    assert.ok(names.includes('suggest_model'))
    assert.ok(names.includes('browser_show'))

    // Scenario mode has no assessment model, so the advice comes from the
    // heuristic instead of waiting on whatever local server this host runs.
    const mockLlm = process.env['COPSE_PANEL_MOCK_LLM']
    process.env['COPSE_PANEL_MOCK_LLM'] = '1'
    const advice = await rpc(bridge, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'suggest_model', arguments: { task: 'Summarize a short file' } },
    }).finally(() => {
      if (mockLlm === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
      else process.env['COPSE_PANEL_MOCK_LLM'] = mockLlm
    })
    assert.equal(rpcResult(advice)['isError'], undefined)
    assert.match(contentText(advice) ?? '', /Assessed demand: (low|mid|top)\nRecommended model:/)
  })

  for (const checkoutMode of ['shared', 'worktree', 'deferred'] as const) {
    it(`keeps preparation permission-gated in a ${checkoutMode} bridge`, async () => {
      const registry = testRegistry([])
      registry.register(preflightWorktreeTool)
      registry.register(prepareWorktreeTool)
      const checkedRoots: (string | null)[] = []
      setPermissionGateForTests(async (check) => {
        assert.equal(check.toolName, 'prepare_worktree')
        checkedRoots.push(getAgentExecutionRoot())
        return false
      })
      bridge = await startAcpNativeBridge(registry, new AbortController().signal, {
        threadId: 'bridge-prepare',
        offerWriteAccess: checkoutMode === 'deferred',
      })
      assert.ok(bridge)
      const root = checkoutMode === 'worktree' ? '/worktrees/prepare' : '/project/checkout'
      bridge.setExecutionContext({
        ...worktreeContext('bridge-prepare', root),
        checkoutMode: checkoutMode === 'worktree' ? 'worktree' : 'shared',
        ...(checkoutMode === 'deferred'
          ? { deferredWorktree: { baseBranch: 'main', requestedAt: 1 } }
          : {}),
      })
      const names = recordArrayOrEmpty(rpcResult(await rpc(bridge, LIST_TOOLS))['tools']).map(
        (tool) => tool['name'],
      )
      assert.ok(names.includes('preflight_worktree'))
      assert.ok(names.includes('prepare_worktree'))
      assert.equal(names.includes('request_write_access'), checkoutMode === 'deferred')

      const denied = await rpc(bridge, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'prepare_worktree',
          arguments: { planFingerprint: 'a'.repeat(64) },
        },
      })
      assert.equal(contentText(denied), 'User rejected the prepare_worktree tool call.')
      assert.deepEqual(checkedRoots, [root])
    })
  }

  it('rejects requests without the per-turn bearer token', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    bridge = await startAcpNativeBridge(testRegistry([]), new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    const unauthorized = await rpc(bridge, LIST_TOOLS, 'wrong-token')
    assert.equal(unauthorized.status, 401)
  })

  // #4144: an offered bridge is mounted only once the agent lists its tools.
  it('records when its own agent lists the tools, and only then', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    bridge = await startAcpNativeBridge(testRegistry([]), new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    assert.equal(bridge.toolsListed(), false)
    assert.equal(bridge.listedToolNames(), null)
    assert.equal(await bridge.whenToolsListed(20), false, 'an unlisted bridge times out')
    const waiting = bridge.whenToolsListed(10_000)
    assert.equal((await rpc(bridge, LIST_TOOLS, 'wrong-token')).status, 401)
    assert.equal(bridge.toolsListed(), false, 'a request without the token is not the agent')
    for (const init of initialized()) await rpc(bridge, init)
    assert.equal(bridge.toolsListed(), false, 'initialize alone is not a mount')
    const listed = await rpc(bridge, LIST_TOOLS)
    assert.equal(bridge.toolsListed(), true)
    // Exactly what the listing returned: what the agent was given, not the offer.
    assert.deepEqual(
      bridge.listedToolNames(),
      recordArrayOrEmpty(rpcResult(listed)['tools']).map((tool) => tool['name']),
    )
    assert.deepEqual([...(bridge.listedToolNames() ?? [])].sort(), ['run_shell', 'staged_diffs'])
    assert.equal(await waiting, true, 'a pending wait wakes on the listing')
    assert.equal(await bridge.whenToolsListed(0), true)
  })

  it('stops waiting for a listing when the wait is aborted', async () => {
    setPermissionGateForTests(() => Promise.resolve(true))
    bridge = await startAcpNativeBridge(testRegistry([]), new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.ok(bridge)
    const stop = new AbortController()
    const waiting = bridge.whenToolsListed(10_000, stop.signal)
    stop.abort()
    assert.equal(await waiting, false)
  })

  it('does not start when no bridgeable tool is registered', async () => {
    const empty = new ToolRegistry()
    bridge = await startAcpNativeBridge(empty, new AbortController().signal, {
      threadId: 'bridge-test',
    })
    assert.equal(bridge, null)
  })
})

describe('ACP bridge delegation attribution', () => {
  it('links one delegated ACP tool call to the next bridge execution of that tool', () => {
    noteAcpBridgeDelegation('thread-a', 'run_shell', 'acp-call-1')
    assert.equal(takeAcpBridgeDelegation('thread-a', 'gh_pr_list', {}), null, 'another tool')
    assert.equal(takeAcpBridgeDelegation('thread-b', 'run_shell', {}), null, 'another thread')
    assert.equal(takeAcpBridgeDelegation('thread-a', 'run_shell', {}), 'acp-call-1')
    assert.equal(takeAcpBridgeDelegation('thread-a', 'run_shell', {}), null, 'consumed once')
  })

  it('names no ACP call when concurrent delegations of one tool cannot be told apart', () => {
    noteAcpBridgeDelegation('thread-c', 'run_shell', 'acp-call-1')
    noteAcpBridgeDelegation('thread-c', 'run_shell', 'acp-call-2')
    assert.equal(takeAcpBridgeDelegation('thread-c', 'run_shell', {}), null)
    assert.equal(takeAcpBridgeDelegation('thread-c', 'run_shell', {}), null, 'nor guessed later')
  })

  it('links by arguments when the ACP request carried them', () => {
    noteAcpBridgeDelegation('thread-d', 'run_shell', 'call-ls', { command: 'ls', cwd: '.' })
    noteAcpBridgeDelegation('thread-d', 'run_shell', 'call-pwd', { command: 'pwd' })
    // Key order differs from the ACP request; the arguments are the same.
    assert.equal(
      takeAcpBridgeDelegation('thread-d', 'run_shell', { cwd: '.', command: 'ls' }),
      'call-ls',
    )
    assert.equal(
      takeAcpBridgeDelegation('thread-d', 'run_shell', { command: 'whoami' }),
      null,
      'an execution with other arguments is not any waiting call',
    )
    assert.equal(takeAcpBridgeDelegation('thread-d', 'run_shell', { command: 'pwd' }), 'call-pwd')
  })

  it('forgets a delegation once the agent reports its call finished', () => {
    noteAcpBridgeDelegation('thread-e', 'run_shell', 'abandoned')
    dropAcpBridgeDelegation('thread-e', 'abandoned')
    assert.equal(
      takeAcpBridgeDelegation('thread-e', 'run_shell', {}),
      null,
      'a later execution is not the abandoned call',
    )
  })
})
