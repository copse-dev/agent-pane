import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { chatGptPlanModelValue } from '@copse/llm/chatgpt-plan.ts'
import {
  acquireWriterLease,
  WRITER_LEASE_FILE,
  type WriterLeaseEnvironment,
} from '@copse/thread-store/writer-lease.ts'
import type { Thread } from '@shared/types'
import {
  type AgentDispatcherDependencies,
  defaultAgentDispatcherDependencies,
} from '../agent-dispatcher.ts'
import { requestApproval } from '../approval.ts'
import { storageSet } from '../storage/storage.ts'
import { FileSupervisedTaskStore, TURN_HOST_TASK_STORE } from '../supervisor/task-store.ts'
import { TaskSupervisor, type EnqueueSupervisedTaskInput } from '../supervisor/task-supervisor.ts'
import { ToolRegistry } from '../tool-registry.ts'
import {
  loadAgentTurnEpoch,
  loadProjectThreadMetas,
  loadThreadMessages,
  saveAgentTurnEpoch,
  saveProjectThread,
  threadDirectoryPath,
} from '../thread-store.ts'
import type { HostToApp, TurnHostClient } from './turn-host-protocol.ts'
import { readHostDispatchRecord } from './host-dispatch-record.ts'
import { HostInferenceRelay } from './host-inference-relay.ts'
import { AGENT_BUSY_LIMIT_MS, RETIRING_COMMANDS_LIMIT_MS, TurnHost } from './turn-host.ts'
import { PendingStoreWrites } from './pending-store-writes.ts'
import { CLIENT_ONLY_THREAD_PROMPT_REFUSAL } from '../../client-only.ts'
import { runTestScenarioOp } from './turn-host-test-scenarios.ts'
import type { ReviewedTurn } from './reviewed-turn.ts'

/** What main's protected review decided, for a prompt with no history or plan. */
const reviewed = (content: string): ReviewedTurn => ({ content, history: [], plan: null })

let root = ''
const savedDir = process.env['COPSE_DIR']
const savedMock = process.env['COPSE_PANEL_MOCK_LLM']
before(() => {
  root = mkdtempSync(join(tmpdir(), 'turn-host-'))
  process.env['COPSE_DIR'] = root
  process.env['COPSE_PANEL_MOCK_LLM'] = '1'
  // The project the turns run in, so each runs the mock model to its reply.
  const checkout = join(root, 'checkout')
  mkdirSync(checkout)
  storageSet('projects', [{ id: 'p1', path: checkout }])
})
after(() => {
  if (savedDir === undefined) delete process.env['COPSE_DIR']
  else process.env['COPSE_DIR'] = savedDir
  if (savedMock === undefined) delete process.env['COPSE_PANEL_MOCK_LLM']
  else process.env['COPSE_PANEL_MOCK_LLM'] = savedMock
  rmSync(root, { recursive: true, force: true })
})

const VERSION = '1.2.3'
const silent = (): void => undefined

function idleThread(id: string, overrides: Partial<Thread> = {}): Thread {
  const at = Date.now() - 60_000
  return {
    id,
    title: 'Plan',
    status: 'idle',
    model: 'claude-sonnet-4-6',
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: at,
    updatedAt: at,
    ...overrides,
  }
}

/** An app on the other end of the line, recording what the host sends it. */
function app(): { client: TurnHostClient; sent: HostToApp[]; joined: () => boolean } {
  const sent: HostToApp[] = []
  let joined = false
  return {
    client: {
      join: (): void => {
        joined = true
      },
      send: (message): void => {
        sent.push(message)
        changes.poke()
      },
    },
    sent,
    joined: () => joined,
  }
}

/** The in-process dispatcher, its threads checked out in a worktree as a schedule's run needs. */
const inWorktree: AgentDispatcherDependencies = {
  ...defaultAgentDispatcherDependencies,
  prepareExecutionContext: async (...args) => {
    const context = await defaultAgentDispatcherDependencies.prepareExecutionContext(...args)
    return context ? { ...context, checkoutMode: 'worktree' as const } : null
  },
}

function host(overrides: Partial<ConstructorParameters<typeof TurnHost>[0]> = {}): {
  host: TurnHost
  broadcast: HostToApp[]
} {
  const broadcast: HostToApp[] = []
  const turnHost = new TurnHost({
    registry: new ToolRegistry(),
    log: silent,
    version: VERSION,
    onIdle: (): void => undefined,
    idleMs: 60_000,
    tasks: hostSupervisor(),
    ...overrides,
  })
  turnHost.bindBroadcast((message) => {
    broadcast.push(message)
    changes.poke()
  })
  return { host: turnHost, broadcast }
}

let supervisors = 0

/** Each host's own task supervisor, in its own store, as the host's entry makes one. */
function hostSupervisor(): TaskSupervisor {
  supervisors += 1
  const supervisor = new TaskSupervisor({
    store: new FileSupervisedTaskStore(
      { COPSE_WORKSPACE_DIR: join(root, `host-tasks-${String(supervisors)}`) },
      TURN_HOST_TASK_STORE,
    ),
  })
  // As `installBackgroundProcessSupervisor` registers: a cancel stops the command.
  supervisor.registerExternalCanceller('shell_process', () => undefined)
  return supervisor
}

/** A background command a host turn of thread `threadId` leaves running. */
function commandInput(threadId: string): EnqueueSupervisedTaskInput {
  return {
    projectId: 'p1',
    threadId,
    handler: 'shell_process',
    provenance: 'agent',
    trigger: { kind: 'immediate' },
    permissionSnapshot: {
      capturedAt: 1,
      autoRunSandboxCommands: true,
      projectSandboxEnabled: false,
      executionRoot: root,
      workspaceTargetKind: 'local',
    },
    reapproveOnWake: true,
    concurrencyClass: 'shell_process',
    maxAttempts: 1,
  }
}

/** Wakes whoever waits on a condition each time something it reads changes. */
class Changes {
  private readonly waiters = new Set<() => void>()
  poke(): void {
    for (const waiter of this.waiters) waiter()
  }
  until(check: () => boolean): Promise<void> {
    if (check()) return Promise.resolve()
    return new Promise((resolve) => {
      const waiter = (): void => {
        if (!check()) return
        this.waiters.delete(waiter)
        resolve()
      }
      this.waiters.add(waiter)
    })
  }
}

const changes = new Changes()

function until(check: () => boolean, _what: string): Promise<void> {
  return changes.until(check)
}

function ended(sent: HostToApp[], id: string): boolean {
  return sent.some((message) => message.t === 'ended' && message.id === id)
}

describe('TurnHost', { timeout: 30_000 }, () => {
  it('gives its turns only to an app that said hello, and their calls only to one of its version', () => {
    const attached: TurnHostClient[] = []
    const relay = new HostInferenceRelay()
    relay.attach = (client): void => {
      attached.push(client)
    }
    const { host: turnHost } = host({ inferenceRelay: relay })
    const silentApp = app()
    turnHost.handle({ t: 'attach' }, silentApp.client)
    const prober = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 4, probe: true }, prober.client)
    turnHost.handle({ t: 'attach' }, prober.client)
    const older = app()
    turnHost.handle({ t: 'hello', version: '0.0.1', protocol: 4 }, older.client)
    turnHost.handle({ t: 'attach' }, older.client)
    const current = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 4 }, current.client)
    turnHost.handle({ t: 'attach' }, current.client)
    // An app that never said hello, or only asked the version, is not attached at all.
    assert.equal(silentApp.joined(), false)
    assert.equal(prober.joined(), false)
    assert.deepEqual(attached, [current.client])
  })

  it('refuses a prompt to another thread with no app, or with only apps that send none', async () => {
    const { host: turnHost, broadcast } = host()
    assert.equal(turnHost.threadPromptRefusal(), 'Open the desktop window to send a prompt.')
    // A client-only app says so at attach: a host turn makes no child it would leave unrun.
    const clientOnly = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 4 }, clientOnly.client)
    turnHost.handle({ t: 'attach', threadPrompts: false }, clientOnly.client)
    assert.equal(turnHost.threadPromptRefusal(), CLIENT_ONLY_THREAD_PROMPT_REFUSAL)
    const command = {
      projectId: 'p1',
      sourceThreadId: 'source',
      thread: idleThread('destination'),
      text: 'Check the tests',
    }
    assert.deepEqual(await turnHost.threadPrompt(command), {
      ok: false,
      error: CLIENT_ONLY_THREAD_PROMPT_REFUSAL,
    })
    assert.ok(!broadcast.some((message) => message.t === 'thread-prompt'))
    // An app that leaves the field out, as an older one does, sends them.
    const full = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 4 }, full.client)
    turnHost.handle({ t: 'attach' }, full.client)
    assert.equal(turnHost.threadPromptRefusal(), null)
    turnHost.left(full.client)
    assert.equal(turnHost.threadPromptRefusal(), CLIENT_ONLY_THREAD_PROMPT_REFUSAL)
    turnHost.left(clientOnly.client)
    assert.equal(turnHost.threadPromptRefusal(), 'Open the desktop window to send a prompt.')
    turnHost.dispose()
  })

  it("gives a turn's leased keys to the relay, and takes them back when it ends", async () => {
    await saveProjectThread('p1', idleThread('k'))
    const relay = new HostInferenceRelay()
    const placed: string[] = []
    relay.placed = (threadId, client, keys): void => {
      placed.push(
        `${threadId} ${client === null ? 'none' : 'app'} ${keys?.routes[0]?.apiKey ?? '-'}`,
      )
    }
    const { host: turnHost, broadcast } = host({ inferenceRelay: relay })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 5 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    const keys = {
      expiresAt: Date.now() + 60_000,
      routes: [
        {
          model: 'm',
          description: {
            kind: 'anthropic' as const,
            model: 'm',
            apiKeySlug: 'anthropic',
            params: {},
          },
          apiKey: 'sk-host',
        },
      ],
    }
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'dk',
        projectId: 'p1',
        threadId: 'k',
        payload: 'Hello',
        reviewed: reviewed('Hello'),
        keys,
      },
      peer.client,
    )
    await until(() => ended([...peer.sent, ...broadcast], 'dk'), 'the turn')
    assert.deepEqual(placed, ['k app sk-host', 'k none -'])
  })

  it('runs turns on two threads and lets each thread go', async () => {
    await saveProjectThread('p1', idleThread('a'))
    await saveProjectThread('p1', idleThread('b'))
    const { host: turnHost, broadcast } = host()
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd1',
        projectId: 'p1',
        threadId: 'a',
        payload: 'Summarise PLAN.md',
        reviewed: reviewed('Summarise PLAN.md'),
      },
      peer.client,
    )
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd2',
        projectId: 'p1',
        threadId: 'b',
        payload: 'List the steps',
        reviewed: reviewed('List the steps'),
      },
      peer.client,
    )
    // An attached app hears it with every other attached app.
    await until(() => ended(broadcast, 'd1') && ended(broadcast, 'd2'), 'both turns')

    assert.equal(peer.sent[0]?.t, 'hello')
    const heard = [...peer.sent, ...broadcast]
    for (const id of ['d1', 'd2']) {
      const kinds = heard.filter((m) => 'id' in m && m.id === id).map((m) => m.t)
      assert.deepEqual(kinds, ['accepted', 'ended'], `turn ${id}`)
      const end = heard.find((m) => m.t === 'ended' && m.id === id)
      assert.equal(end && 'error' in end ? end.error : undefined, undefined)
    }
    for (const threadId of ['a', 'b']) {
      const roles = (await loadThreadMessages('p1', threadId)).map((m) => m.role)
      // No optimistic bubble was claimed, so the host accepts the reviewed
      // prompt under a fresh id, as main does in process, then writes the reply.
      assert.deepEqual(roles, ['user', 'assistant'], `thread ${threadId}`)
      const meta = (await loadProjectThreadMetas('p1')).find((m) => m.id === threadId)
      assert.equal(meta?.status, 'idle')
      assert.equal(existsSync(join(threadDirectoryPath('p1', threadId), WRITER_LEASE_FILE)), false)
      assert.ok(
        broadcast.some((m) => m.t === 'chunk' && m.threadId === threadId),
        `the attached app saw thread ${threadId} stream`,
      )
    }
    assert.deepEqual(turnHost.activeThreadIds(), [])
    const record = await readHostDispatchRecord(threadDirectoryPath('p1', 'a'))
    assert.equal(record?.operationId, 'd1')
    assert.equal(record.state, 'ended')
    turnHost.dispose()
  })

  it("runs main's continuation of a turn as a machine turn, under the host's own turn tree", async () => {
    await saveProjectThread('p1', idleThread('m'))
    // The host ran this thread's turns, so its turn tree is the one it has.
    await saveAgentTurnEpoch('p1', 'm', { turnTreeId: 'host-tree', continuationUsed: 0 })
    const { host: turnHost, broadcast } = host()
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'dm',
        projectId: 'p1',
        threadId: 'm',
        payload: JSON.stringify({ content: 'Continue', invokedSkills: [], priorTodos: [] }),
        reviewed: {
          ...reviewed('Continue'),
          machine: { operationId: 'op-1', turnTreeId: 'app-tree', display: 'Continuing.' },
        },
      },
      peer.client,
    )
    await until(() => ended(broadcast, 'dm'), 'the continuation')
    const heard = [...peer.sent, ...broadcast].filter((m) => 'id' in m && m.id === 'dm')
    assert.deepEqual(
      heard.map((m) => m.t),
      ['accepted', 'ended'],
    )
    const messages = await loadThreadMessages('p1', 'm')
    assert.deepEqual(
      messages.map((m) => m.role),
      ['user', 'assistant'],
    )
    // The transcript shows main's line for it, not the model-facing prompt.
    assert.equal(messages[0]?.content, 'Continuing.')
    assert.equal((await loadAgentTurnEpoch('p1', 'm'))?.continuationUsed, 1)
    turnHost.dispose()
  })

  it('stops a turn whose Stop came while it was still starting', async () => {
    await saveProjectThread('p1', idleThread('early-stop'))
    const { host: turnHost, broadcast } = host()
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd-early',
        projectId: 'p1',
        threadId: 'early-stop',
        payload: 'Summarise PLAN.md',
        reviewed: reviewed('Summarise PLAN.md'),
      },
      peer.client,
    )
    // Before the host has checked the turn, read the profile or claimed the thread.
    turnHost.handle({ t: 'stop', threadId: 'early-stop' }, peer.client)
    await until(() => ended([...peer.sent, ...broadcast], 'd-early'), 'the turn')
    const roles = (await loadThreadMessages('p1', 'early-stop')).map((m) => m.role)
    assert.ok(!roles.includes('assistant'), `the stopped turn wrote no reply: ${roles.join()}`)
    turnHost.dispose()
  })

  it("stops a starting turn though the thread's previous turn ends after the Stop", async () => {
    await saveProjectThread('p1', idleThread('stop-behind'))
    const firstRun = Promise.withResolvers<undefined>()
    const reload = Promise.withResolvers<undefined>()
    let runs = 0
    const { host: turnHost, broadcast } = host({
      dispatcher: {
        ...defaultAgentDispatcherDependencies,
        // The first turn waits at its run; the next runs at once.
        run: async (...args) => {
          runs += 1
          changes.poke()
          if (runs === 1) await firstRun.promise
          return defaultAgentDispatcherDependencies.run(...args)
        },
      },
      // The next turn waits here, still starting, until let go.
      reloadProfile: () => reload.promise,
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    const dispatch = (id: string, payload: string): void => {
      turnHost.handle(
        {
          t: 'dispatch',
          id,
          projectId: 'p1',
          threadId: 'stop-behind',
          payload,
          reviewed: reviewed(payload),
        },
        peer.client,
      )
    }
    dispatch('d-first', 'Summarise PLAN.md')
    await until(() => runs === 1, 'the first run')
    turnHost.handle({ t: 'profile-changed' }, peer.client)
    dispatch('d-next', 'And README.md')
    // One Stop reaches both: the first turn's, and the next one's still starting.
    turnHost.handle({ t: 'stop', threadId: 'stop-behind' }, peer.client)
    firstRun.resolve(undefined)
    await until(() => ended([...peer.sent, ...broadcast], 'd-first'), 'the first turn')
    // The model's reply, as the first turn got it before the Stop reached its run.
    const reply = (await loadThreadMessages('p1', 'stop-behind')).findLast(
      (m) => m.role === 'assistant',
    )?.content
    assert.ok(typeof reply === 'string' && reply, 'the first turn replied')
    const replies = async (): Promise<number> =>
      (await loadThreadMessages('p1', 'stop-behind')).filter(
        (m) => typeof m.content === 'string' && m.content.includes(reply),
      ).length
    const before = await replies()

    // The first turn's end does not undo the Stop the next turn was given.
    reload.resolve(undefined)
    await until(() => ended([...peer.sent, ...broadcast], 'd-next'), 'the next turn')
    assert.equal(runs, 2, 'the next turn ran')
    assert.equal(await replies(), before, 'the stopped next turn wrote no reply')
    turnHost.dispose()
  })

  it("asks the window about a turn's prompt, again of a window that opens later", async () => {
    await saveProjectThread('p1', idleThread('q'))
    const answers: boolean[] = []
    const { host: turnHost, broadcast } = host({
      dispatcher: {
        ...defaultAgentDispatcherDependencies,
        // A tool's gate asks before the turn goes on.
        run: async (...args) => {
          const response = await requestApproval({ title: 'Run ls?', body: 'ls', type: 'shell' })
          answers.push(response.approved)
          return defaultAgentDispatcherDependencies.run(...args)
        },
      },
    })
    const first = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, first.client)
    turnHost.handle({ t: 'attach' }, first.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd9',
        projectId: 'p1',
        threadId: 'q',
        payload: 'List files',
        reviewed: reviewed('List files'),
      },
      first.client,
    )
    await until(() => broadcast.some((m) => m.t === 'approval'), 'the prompt')
    const prompt = broadcast.find((m) => m.t === 'approval')
    assert.equal(prompt?.t, 'approval')
    assert.deepEqual(
      [prompt.projectId, prompt.threadId, prompt.request.title],
      ['p1', 'q', 'Run ls?'],
    )

    // The window closed and another opened: it is asked the same prompt.
    turnHost.left()
    const second = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, second.client)
    turnHost.handle({ t: 'attach' }, second.client)
    await until(
      () => second.sent.some((m) => m.t === 'approval' && m.id === prompt.id),
      'the prompt again',
    )
    turnHost.handle(
      { t: 'approval-answer', id: prompt.id, response: { approved: true, remember: false } },
      second.client,
    )
    await until(() => ended(broadcast, 'd9'), 'the turn')
    assert.deepEqual(answers, [true])
    assert.ok(broadcast.some((m) => m.t === 'approval-cancel' && m.id === prompt.id))
    turnHost.dispose()
  })

  it("keeps a turn's open prompt through send-now, and drops it on Stop", async () => {
    await saveProjectThread('p1', idleThread('sn'))
    const answers: boolean[] = []
    const { host: turnHost, broadcast } = host({
      dispatcher: {
        ...defaultAgentDispatcherDependencies,
        run: async (...args) => {
          const response = await requestApproval({ title: 'Run ls?', body: 'ls', type: 'shell' })
          answers.push(response.approved)
          return defaultAgentDispatcherDependencies.run(...args)
        },
      },
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd-sn',
        projectId: 'p1',
        threadId: 'sn',
        payload: 'List files',
        reviewed: reviewed('List files'),
      },
      peer.client,
    )
    await until(() => broadcast.some((m) => m.t === 'approval'), 'the prompt')
    const prompt = broadcast.find((m) => m.t === 'approval')
    assert.equal(prompt?.t, 'approval')
    // Send-now interrupts the run, as in the app, but the thread's prompts stay.
    turnHost.handle({ t: 'stop', threadId: 'sn', reason: 'send_now' }, peer.client)
    await Promise.resolve()
    assert.deepEqual(answers, [])
    assert.ok(!broadcast.some((m) => m.t === 'approval-cancel' && m.id === prompt.id))
    // A Stop drops them.
    turnHost.handle({ t: 'stop', threadId: 'sn' }, peer.client)
    await until(() => answers.length === 1, 'the prompt dropped')
    assert.deepEqual(answers, [false])
    await until(() => ended(broadcast, 'd-sn'), 'the turn')
    turnHost.dispose()
  })

  it("sends a turn's store writes to an attached app, and rereads the profile the app changed", async () => {
    await saveProjectThread('p1', idleThread('w'))
    let reloads = 0
    const { host: turnHost, broadcast } = host({
      reloadProfile: () => {
        reloads += 1
        return Promise.resolve()
      },
    })
    // Nobody to save it: kept in memory only.
    turnHost.storeWrite('settings', [{ key: 'model', value: 'mock' }])
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    turnHost.storeWrite('settings', [{ key: 'model', value: 'mock' }])
    assert.deepEqual(
      broadcast.filter((m) => m.t === 'store-write'),
      [{ t: 'store-write', store: 'settings', changes: [{ key: 'model', value: 'mock' }] }],
    )

    turnHost.handle({ t: 'profile-changed' }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd11',
        projectId: 'p1',
        threadId: 'w',
        payload: 'Hello',
        reviewed: reviewed('Hello'),
      },
      peer.client,
    )
    await until(() => ended(broadcast, 'd11'), 'the turn')
    assert.equal(reloads, 1)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd12',
        projectId: 'p1',
        threadId: 'w',
        payload: 'Again',
        reviewed: reviewed('Again'),
      },
      peer.client,
    )
    await until(() => ended(broadcast, 'd12'), 'the second turn')
    assert.equal(reloads, 1, 'nothing changed since')
    turnHost.dispose()
  })

  it('keeps a write made with no app attached for the next app of its version', async () => {
    const file = join(root, 'pending', 'writes.jsonl')
    const pending = await PendingStoreWrites.load(file, silent)
    const { host: turnHost, broadcast } = host({ pendingStoreWrites: pending })
    turnHost.storeWrite('config', [{ key: 'remote-agent-session:t1', value: { runs: 1 } }])
    assert.ok(existsSync(file), 'kept on disk, for a host that exits before an app comes')
    // An app of another version, or one only asking, is not handed them.
    const other = app()
    turnHost.handle({ t: 'hello', version: '0.0.0-other', protocol: 2 }, other.client)
    turnHost.handle({ t: 'attach' }, other.client)
    assert.ok(!other.sent.some((m) => m.t === 'store-write'))
    turnHost.left(other.client)
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    assert.deepEqual(
      peer.sent.filter((m) => m.t === 'store-write'),
      [
        {
          t: 'store-write',
          store: 'config',
          changes: [{ key: 'remote-agent-session:t1', value: { runs: 1 } }],
          seq: 1,
        },
      ],
    )
    await until(() => peer.sent.at(-1)?.t === 'attached', 'the end of the handover')
    assert.equal(peer.sent.filter((m) => m.t === 'attached').length, 1)
    // Kept until the app says it saved them: one that exits first loses none.
    assert.equal(pending.size, 1)
    turnHost.handle({ t: 'store-write-saved', seq: 1 }, other.client)
    assert.equal(pending.size, 1, 'only the app handed them can say so')
    turnHost.handle({ t: 'store-write-saved', seq: 1 }, peer.client)
    assert.equal(pending.size, 0)
    assert.ok(!existsSync(file), 'handed over once')
    assert.ok(!broadcast.some((m) => m.t === 'store-write'))
    turnHost.dispose()
  })

  it('ends the handover only once a scheduled minute under way has recorded its run', async () => {
    const minute = Promise.withResolvers<undefined>()
    const { host: turnHost, broadcast } = host({ handedBack: () => minute.promise })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    // The run's records reach the attached app as it writes them.
    turnHost.storeWrite('config', [{ key: 'automations', value: { lastRunAt: 1 } }])
    // Every pending callback runs first, so a host that did not wait would have said it.
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(!peer.sent.some((m) => m.t === 'attached'), 'not while the minute runs')
    minute.resolve(undefined)
    await until(() => peer.sent.some((m) => m.t === 'attached'), 'the end of the handover')
    assert.ok(
      broadcast.some((m) => m.t === 'store-write'),
      'sent before it, as it was written',
    )
    assert.equal(peer.sent.filter((m) => m.t === 'attached').length, 1)
    turnHost.dispose()
  })

  it('says when a quit has stopped every turn it runs', async () => {
    await saveProjectThread('p1', idleThread('q'))
    const { host: turnHost } = host()
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'dq',
        projectId: 'p1',
        threadId: 'q',
        payload: 'Hello',
        reviewed: reviewed('Hello'),
      },
      peer.client,
    )
    turnHost.handle({ t: 'stop-all', reason: 'quit' }, peer.client)
    await until(() => peer.sent.some((m) => m.t === 'stopped-all'), 'the stop')
    assert.ok(
      peer.sent.findIndex((m) => m.t === 'ended' && m.id === 'dq') <
        peer.sent.findIndex((m) => m.t === 'stopped-all'),
      'only once the turn has ended',
    )
    turnHost.dispose()
  })

  it('stops for a quit a turn still starting, before it says all are stopped', async () => {
    await saveProjectThread('p1', idleThread('quit-starting'))
    const reload = Promise.withResolvers<undefined>()
    let runs = 0
    const { host: turnHost, broadcast } = host({
      dispatcher: {
        ...defaultAgentDispatcherDependencies,
        run: (...args) => {
          runs += 1
          return defaultAgentDispatcherDependencies.run(...args)
        },
      },
      reloadProfile: () => reload.promise,
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    turnHost.handle({ t: 'profile-changed' }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd-quit',
        projectId: 'p1',
        threadId: 'quit-starting',
        payload: 'Hello',
        reviewed: reviewed('Hello'),
      },
      peer.client,
    )
    turnHost.handle({ t: 'stop-all', reason: 'quit' }, peer.client)
    reload.resolve(undefined)
    await until(() => peer.sent.some((m) => m.t === 'stopped-all'), 'the stop')
    assert.ok(
      [...peer.sent, ...broadcast].some(
        (m) => (m.t === 'ended' || m.t === 'refused') && m.id === 'd-quit',
      ),
      'the starting turn is over before the host says all are stopped',
    )
    const roles = (await loadThreadMessages('p1', 'quit-starting')).map((m) => m.role)
    assert.ok(runs <= 1 && !roles.includes('assistant'), `no reply: ${roles.join()}`)
    turnHost.dispose()
  })

  it('runs a repeated operation id once, and reports it by id', async () => {
    await saveProjectThread('p1', idleThread('g'))
    const { host: turnHost } = host()
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    const dispatch = {
      t: 'dispatch' as const,
      id: 'd7',
      projectId: 'p1',
      threadId: 'g',
      payload: 'Hello',
      reviewed: reviewed('Hello'),
    }
    turnHost.handle(dispatch, peer.client)
    await until(() => ended(peer.sent, 'd7'), 'the turn')
    // The app lost the answer and sends the same operation again.
    turnHost.handle(dispatch, peer.client)
    turnHost.handle({ t: 'status', id: 'd7' }, peer.client)
    turnHost.handle({ t: 'status', id: 'never-sent' }, peer.client)
    await until(() => peer.sent.filter((m) => m.t === 'status').length === 3, 'the answers')
    assert.deepEqual(
      peer.sent.flatMap((m) => (m.t === 'status' ? [[m.id, m.state]] : [])),
      [
        ['d7', 'ended'],
        ['d7', 'ended'],
        ['never-sent', 'unknown'],
      ],
    )
    assert.deepEqual(
      (await loadThreadMessages('p1', 'g')).map((message) => message.role),
      ['user', 'assistant'],
      'one prompt and one reply, not two',
    )
    turnHost.dispose()
  })

  it("runs a host turn on the app's scripted scenario, and reports it", async () => {
    await saveProjectThread('p1', idleThread('s'))
    const { host: turnHost } = host({ testScenario: runTestScenarioOp })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    const scenario = {
      title: 'Scripted',
      turns: [{ user: 'Hello scripted', responses: [{ text: 'Scripted reply' }] }],
    }
    turnHost.handle(
      { t: 'test-scenario', id: 'x1', op: { kind: 'set', scenarioId: 'host-s', scenario } },
      peer.client,
    )
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd-s',
        projectId: 'p1',
        threadId: 's',
        payload: 'Hello scripted',
        reviewed: reviewed('Hello scripted'),
      },
      peer.client,
    )
    await until(() => ended(peer.sent, 'd-s'), 'the scripted turn')
    const messages = await loadThreadMessages('p1', 's')
    assert.ok(JSON.stringify(messages).includes('Scripted reply'))
    turnHost.handle(
      { t: 'test-scenario', id: 'x2', op: { kind: 'status', scenarioId: 'host-s' } },
      peer.client,
    )
    const result = peer.sent.find((m) => m.t === 'test-scenario-result' && m.id === 'x2')
    assert.equal(result?.t === 'test-scenario-result' && result.status?.complete, true)
    turnHost.handle({ t: 'test-scenario', id: 'x3', op: { kind: 'clear' } }, peer.client)
    turnHost.dispose()

    // A host built without test scenarios says so rather than running one.
    const { host: plain } = host()
    plain.handle({ t: 'test-scenario', id: 'x4', op: { kind: 'clear' } }, peer.client)
    const refused = peer.sent.find((m) => m.t === 'test-scenario-result' && m.id === 'x4')
    assert.match(refused?.t === 'test-scenario-result' ? (refused.error ?? '') : '', /no test/)
    plain.dispose()
  })

  it('stays for an app of another version that only asks', () => {
    let idle = 0
    const { host: turnHost } = host({
      onIdle: () => {
        idle += 1
      },
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: '9.9.9', protocol: 3, probe: true }, peer.client)
    assert.ok(peer.sent.some((m) => m.t === 'hello'))
    assert.equal(idle, 0)
    turnHost.dispose()
  })

  it('runs nothing for an app of another version, and retires', async () => {
    await saveProjectThread('p1', idleThread('c'))
    let idle = 0
    const { host: turnHost } = host({
      onIdle: () => {
        idle += 1
        changes.poke()
      },
    })
    const peer = app()
    assert.equal(turnHost.isRetiring, false)
    turnHost.handle({ t: 'hello', version: '9.9.9', protocol: 2 }, peer.client)
    assert.equal(turnHost.isRetiring, true, 'so it runs no more schedules')
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd3',
        projectId: 'p1',
        threadId: 'c',
        payload: 'Hello',
        reviewed: reviewed('Hello'),
      },
      peer.client,
    )
    await until(() => peer.sent.some((m) => m.t === 'refused'), 'the refusal')
    assert.equal(idle, 1, 'a retiring host with no turns goes at once')
    assert.equal((await loadThreadMessages('p1', 'c')).length, 0)
    turnHost.dispose()
  })

  it('leaves turns it cannot run to the app', async () => {
    await saveProjectThread(
      'p1',
      idleThread('d', { model: chatGptPlanModelValue('codex', 'gpt-5') }),
    )
    await saveProjectThread('p1', idleThread('e'))
    const { host: turnHost } = host()
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd4',
        projectId: 'p1',
        threadId: 'd',
        payload: 'Hello',
        reviewed: reviewed('Hello'),
      },
      peer.client,
    )
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd5',
        projectId: 'p1',
        threadId: 'e',
        payload: JSON.stringify({ content: 'Hello', model: 'acp:claude-acp' }),
        reviewed: reviewed('Hello'),
      },
      peer.client,
    )
    await until(() => peer.sent.filter((m) => m.t === 'refused').length === 2, 'both refusals')
    const reasons = peer.sent.flatMap((m) => (m.t === 'refused' ? [m.reason] : []))
    // Refused for good, not busy.
    assert.ok(peer.sent.every((m) => m.t !== 'refused' || m.code === undefined))
    assert.match(reasons.join('\n'), /ChatGPT/)
    assert.match(reasons.join('\n'), /external coding agent/)
    for (const threadId of ['d', 'e']) {
      assert.equal((await loadThreadMessages('p1', threadId)).length, 0)
    }
    turnHost.dispose()
  })

  it('refuses a thread another process holds', async () => {
    await saveProjectThread('p1', idleThread('f'))
    const other: WriterLeaseEnvironment = {
      owner: { id: 'the-app', host: hostname(), pid: process.ppid },
      now: Date.now,
      isAlive: () => true,
    }
    const held = await acquireWriterLease(threadDirectoryPath('p1', 'f'), 'f', other)
    assert.equal(held.status, 'acquired')
    const { host: turnHost } = host()
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle(
      {
        t: 'dispatch',
        id: 'd6',
        projectId: 'p1',
        threadId: 'f',
        payload: 'Hello',
        reviewed: reviewed('Hello'),
      },
      peer.client,
    )
    await until(() => peer.sent.some((m) => m.t === 'refused' || m.t === 'ended'), 'an answer')
    const kinds = peer.sent.filter((m) => 'id' in m && m.id === 'd6').map((m) => m.t)
    assert.deepEqual(kinds, ['refused'])
    // Busy, said so a client that runs no turn itself queues the prompt.
    const refusal = peer.sent.find((m) => m.t === 'refused' && m.id === 'd6')
    assert.equal(refusal?.t === 'refused' ? refusal.code : undefined, 'thread-busy')
    assert.equal(
      await readHostDispatchRecord(threadDirectoryPath('p1', 'f')),
      null,
      'a refused turn leaves no record, so the app may run it',
    )
    assert.equal((await loadThreadMessages('p1', 'f')).length, 0)
    turnHost.dispose()
  })

  it("wakes a turn on the thread's model and reasoning, Copse managed whatever its metadata says", async () => {
    // The renderer writes a thread's execution mode into its saved metadata.
    await saveProjectThread('p1', idleThread('w', { reasoning: 'high', executionMode: 'agent' }))
    const seen: Array<Parameters<typeof defaultAgentDispatcherDependencies.run>[5]> = []
    const { host: turnHost } = host({
      dispatcher: {
        ...defaultAgentDispatcherDependencies,
        run: (...args) => {
          seen.push(args[5])
          return defaultAgentDispatcherDependencies.run(...args)
        },
      },
    })
    const result = await turnHost.runWake({
      operationId: 'wake-w',
      owner: { projectId: 'p1', threadId: 'w' },
      // A thread with no saved epoch keys its turn tree by its id.
      turnTreeId: 'w',
      exitCode: 0,
      timedOut: false,
    })
    assert.equal(result, 'completed')
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.model, 'claude-sonnet-4-6')
    assert.equal(seen[0].reasoning, 'high')
    assert.equal(seen[0].executionMode, undefined)
    turnHost.dispose()
  })

  it("continues an agent's turn once its bridged tool call finished, once per thread", async () => {
    await saveProjectThread('p1', idleThread('tool'))
    const prompts: string[] = []
    const { host: turnHost, broadcast } = host({
      dispatcher: {
        ...defaultAgentDispatcherDependencies,
        run: (...args) => {
          prompts.push(JSON.stringify(args[1]))
          return defaultAgentDispatcherDependencies.run(...args)
        },
      },
    })
    const completion = {
      operationId: 'tool-1',
      owner: { projectId: 'p1', threadId: 'tool' },
      turnTreeId: 'tool',
      toolName: 'run_tests',
      alreadyObserved: (): boolean => false,
    }
    const first = turnHost.runToolCompletion(completion, 'The tests passed.')
    // A second completion for the thread while the first runs is stale.
    assert.equal(await turnHost.runToolCompletion(completion, 'again'), 'stale')
    assert.equal(await first, 'completed')
    assert.equal(prompts.length, 1)
    assert.ok(prompts[0]?.includes('The tests passed.'))
    assert.ok(
      broadcast.some(
        (message) =>
          message.t === 'taken' && message.projectId === 'p1' && message.threadId === 'tool',
      ),
    )
    turnHost.dispose()
  })

  it("waits for the app to let the thread's agent go before it claims a wake", async () => {
    await saveProjectThread('p1', idleThread('wait'))
    let runs = 0
    const { host: turnHost } = host({
      releaseRetryMs: 1,
      dispatcher: {
        ...defaultAgentDispatcherDependencies,
        run: (...args) => {
          runs += 1
          return defaultAgentDispatcherDependencies.run(...args)
        },
      },
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    const woken = turnHost.runWake({
      operationId: 'wake-wait',
      owner: { projectId: 'p1', threadId: 'wait' },
      turnTreeId: 'wait',
      exitCode: 0,
      timedOut: false,
    })
    // The app's copy is still busy: no turn yet, and it asks again.
    const asks = (): Extract<(typeof peer.sent)[number], { t: 'release-agent' }>[] =>
      peer.sent.filter((m) => m.t === 'release-agent')
    await until(() => asks().length === 1, 'first ask')
    turnHost.handle({ t: 'agent-released', id: asks()[0]?.id ?? '', released: false }, peer.client)
    await until(() => asks().length === 2, 'second ask')
    assert.equal(runs, 0)
    // Meanwhile the app's own turn of the thread is told the host keeps the agent.
    turnHost.handle({ t: 'release-agent', id: 'app-ask', threadId: 'wait' }, peer.client)
    assert.ok(peer.sent.some((m) => m.t === 'agent-released' && m.id === 'app-ask' && !m.released))
    turnHost.handle({ t: 'agent-released', id: asks()[1]?.id ?? '', released: true }, peer.client)
    assert.equal(await woken, 'completed')
    assert.equal(runs, 1)
    turnHost.dispose()
  })

  it("lets a thread's agent go when the app asks, and says whether it did", async () => {
    const asked: string[] = []
    const { host: turnHost } = host({
      releaseAgent: (threadId) => {
        asked.push(threadId)
        return threadId === 'busy'
          ? Promise.resolve(false)
          : Promise.reject(new Error('gone wrong'))
      },
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'release-agent', id: 'r1', threadId: 'busy' }, peer.client)
    turnHost.handle({ t: 'release-agent', id: 'r2', threadId: 'broken' }, peer.client)
    await until(() => peer.sent.filter((m) => m.t === 'agent-released').length === 2, 'answers')
    const answers = peer.sent.filter((m) => m.t === 'agent-released')
    assert.deepEqual(answers, [
      { t: 'agent-released', id: 'r1', released: false },
      { t: 'agent-released', id: 'r2', released: false },
    ])
    assert.deepEqual(asked, ['busy', 'broken'])
    turnHost.dispose()
  })

  it("removes its turns' code containers as the app asks, and after a quit's turns", async () => {
    const agentsStopped = Promise.withResolvers<undefined>()
    const calls: string[] = []
    const logged: string[] = []
    let failNext = false
    const { host: turnHost } = host({
      log: (line) => {
        logged.push(line)
        changes.poke()
      },
      stopAgentTurns: () => agentsStopped.promise,
      codeCells: {
        discard: (owner): Promise<void> => {
          calls.push(`discard ${owner.projectId}/${owner.threadId}`)
          return Promise.resolve()
        },
        stopAll: (): Promise<void> => {
          calls.push('stop all')
          changes.poke()
          if (!failNext) return Promise.resolve()
          failNext = false
          return Promise.reject(new Error('engine gone'))
        },
      },
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    peer.sent.length = 0
    turnHost.handle({ t: 'discard-code-cells', projectId: 'p1', threadId: 't1' }, peer.client)
    failNext = true
    turnHost.handle({ t: 'stop-code-cells' }, peer.client)
    assert.deepEqual(calls, ['discard p1/t1', 'stop all'])
    assert.deepEqual(peer.sent, [], 'neither has an answer')
    await until(() => logged.some((line) => line.includes('engine gone')), 'the failure logged')

    // A quit that keeps no turns removes them once nothing runs here.
    turnHost.handle({ t: 'stop-all', reason: 'quit' }, peer.client)
    await Promise.resolve()
    assert.deepEqual(calls, ['discard p1/t1', 'stop all'], 'not while the agents still stop')
    agentsStopped.resolve(undefined)
    await until(() => peer.sent.some((m) => m.t === 'stopped-all'), 'stopped-all')
    assert.deepEqual(calls, ['discard p1/t1', 'stop all', 'stop all'])
    turnHost.dispose()
  })

  it("stops the agents' own turns for a quit, and says so only once they stopped", async () => {
    const agentsStopped = Promise.withResolvers<undefined>()
    let asked = 0
    const stoppedHere: string[] = []
    const { host: turnHost } = host({
      stopAgentTurns: () => {
        asked += 1
        return agentsStopped.promise
      },
      stopAgent: (threadId) => stoppedHere.push(threadId),
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'stop-all', reason: 'quit' }, peer.client)
    await Promise.resolve()
    assert.equal(asked, 1)
    assert.ok(!peer.sent.some((m) => m.t === 'stopped-all'), 'not before the agents stopped')
    agentsStopped.resolve(undefined)
    await until(() => peer.sent.some((m) => m.t === 'stopped-all'), 'stopped-all')
    // A Stop for a thread with no turn of ours reaches its agent's own turn; a quit's does not.
    turnHost.handle({ t: 'stop', threadId: 'self-started' }, peer.client)
    turnHost.handle({ t: 'stop', threadId: 'quitting', reason: 'quit' }, peer.client)
    assert.deepEqual(stoppedHere, ['self-started'])
    // After a quit an agent here starts no turn of its own until an app is back.
    const claim = (): Promise<{ status: string }> =>
      turnHost.agentInitiatedTurns.claimAgentInitiatedTurn('p1', 't1', { override: false })
    assert.deepEqual(await claim(), { status: 'refused' })
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2, probe: true }, app().client)
    assert.deepEqual(await claim(), { status: 'refused' }, 'a probe is no app back')
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, app().client)
    assert.notEqual((await claim()).status, 'refused')
    turnHost.dispose()
  })

  it('has the attached app let a thread agent go before a turn it started itself', async (context) => {
    const { host: turnHost } = host({ releaseTimeoutMs: 1_000 })
    // No app attached: none holds the agent.
    assert.equal(await turnHost.releaseInApp('t1'), true)
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    const asked = turnHost.releaseInApp('t1')
    const ask = peer.sent.find((m) => m.t === 'release-agent')
    assert.ok(ask?.t === 'release-agent' && ask.threadId === 't1')
    turnHost.handle({ t: 'agent-released', id: ask.id, released: true }, peer.client)
    assert.equal(await asked, true)
    // An app that does not answer counts as still holding it.
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const silent = turnHost.releaseInApp('t1')
    context.mock.timers.tick(1_000)
    assert.equal(await silent, false)
    // Once the app has gone, nothing is asked.
    turnHost.left(peer.client)
    assert.equal(await turnHost.releaseInApp('t1'), true)
    turnHost.dispose()
  })

  it('stays up while an agent works on a turn it started itself', (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    let idle = 0
    let busy = true
    const { host: turnHost } = host({
      idleMs: 1_000,
      onIdle: () => (idle += 1),
      agentsBusy: () => busy,
    })
    context.mock.timers.tick(5_000)
    assert.equal(idle, 0, 'a working agent keeps the host up')
    busy = false
    context.mock.timers.tick(1_000)
    assert.equal(idle, 1)
    turnHost.dispose()
  })

  it('retires only once its agents are done with turns they started themselves', (context) => {
    let idle = 0
    let busy = true
    const { host: turnHost } = host({ onIdle: () => (idle += 1), agentsBusy: () => busy })
    context.mock.timers.enable({ apis: ['setTimeout'] })
    turnHost.retire()
    context.mock.timers.tick(60_000)
    assert.equal(idle, 0, 'a working agent keeps a retiring host up')
    busy = false
    context.mock.timers.tick(5_000)
    assert.equal(idle, 1)
    turnHost.dispose()
  })

  it('retires only once its background tasks are done, or past the limit', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    let idle = 0
    let now = 0
    const { host: turnHost } = host({ onIdle: () => (idle += 1), now: () => now })
    const task = await turnHost.tasks.background.adoptRunning(commandInput('t1'), 'bg-retiring')
    // An update retires this host while the command runs.
    turnHost.retire()
    context.mock.timers.tick(60_000)
    assert.equal(idle, 0, 'a running background task keeps a retiring host up')

    // Past the limit it stops the command and fails the task itself.
    now = RETIRING_COMMANDS_LIMIT_MS
    context.mock.timers.tick(5_000)
    await until(
      () => turnHost.tasks.background.get('p1', task.taskId)?.state === 'failed',
      'the failed task',
    )
    context.mock.timers.tick(5_000)
    assert.equal(idle, 1, 'nothing left running: it retires')
    turnHost.dispose()
  })

  it('stops waiting on an agent that stays busy past the limit', (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    let idle = 0
    let now = 0
    const { host: turnHost } = host({
      idleMs: 1_000,
      onIdle: () => (idle += 1),
      agentsBusy: () => true,
      now: () => now,
    })
    context.mock.timers.tick(1_000)
    assert.equal(idle, 0)
    now = AGENT_BUSY_LIMIT_MS
    context.mock.timers.tick(1_000)
    assert.equal(idle, 1, 'a tool call the agent never settled does not hold the host for good')
    turnHost.dispose()
  })

  it("answers an app's requests about operations, commands and scenarios, with nothing running", async () => {
    const logged: string[] = []
    const stoppedAgents: string[] = []
    const { host: turnHost, broadcast } = host({
      log: (line) => logged.push(line),
      stopAgent: (threadId) => stoppedAgents.push(threadId),
      stopAgentTurns: () => Promise.reject(new Error('agents gone')),
      testScenario: (op) => {
        if (op.kind === 'clear') throw new Error('nothing to clear')
        return undefined
      },
    })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 4 }, peer.client)
    const answers = (): HostToApp[] => peer.sent.filter((message) => message.t !== 'hello')

    // An operation it never saw, and commands it never started.
    turnHost.handle({ t: 'status', id: 'never' }, peer.client)
    const owner = { projectId: 'p1', threadId: 'nobody', processId: 'gone' }
    turnHost.handle({ t: 'process', id: 'ps', op: 'stop', ...owner }, peer.client)
    turnHost.handle({ t: 'process', id: 'pa', op: 'alive', ...owner }, peer.client)
    turnHost.handle({ t: 'process', id: 'pl', op: 'logs', ...owner }, peer.client)
    turnHost.handle({ t: 'processes', id: 'all' }, peer.client)
    // A scenario op the host's runner throws on comes back as its error.
    turnHost.handle(
      { t: 'test-scenario', id: 'ok', op: { kind: 'status', scenarioId: 's' } },
      peer.client,
    )
    turnHost.handle({ t: 'test-scenario', id: 'bad', op: { kind: 'clear' } }, peer.client)
    assert.deepEqual(answers(), [
      { t: 'status', id: 'never', state: 'unknown' },
      { t: 'process-result', id: 'ps', ok: false },
      { t: 'process-result', id: 'pa', ok: false },
      { t: 'process-result', id: 'pl', ok: false, logs: null },
      { t: 'processes-result', id: 'all', processes: [] },
      { t: 'test-scenario-result', id: 'ok' },
      { t: 'test-scenario-result', id: 'bad', error: 'nothing to clear' },
    ])

    // Late answers to prompts that already settled change nothing.
    peer.sent.length = 0
    turnHost.handle(
      { t: 'approval-answer', id: 'late', response: { approved: true, remember: false } },
      peer.client,
    )
    turnHost.handle({ t: 'review-diff-answer', id: 'late', approved: true }, peer.client)
    turnHost.handle({ t: 'ssh-prompt-answer', id: 'late', response: { value: '' } }, peer.client)
    turnHost.handle(
      { t: 'thread-prompt-answer', id: 'late', result: { ok: true, queued: false } },
      peer.client,
    )
    turnHost.handle({ t: 'ask-user-answer', id: 'late', result: { answers: [] } }, peer.client)
    turnHost.handle({ t: 'task-call-answer', id: 'late', result: { task: null } }, peer.client)
    turnHost.handle({ t: 'profile-changed' }, peer.client)
    // A model call's chunk with no relay to take it.
    turnHost.handle({ t: 'infer-alive', id: 'no-relay' }, peer.client)
    assert.deepEqual(peer.sent, [])

    // With no window attached, a host turn cannot prompt another thread.
    const promptCommand = {
      projectId: 'p1',
      sourceThreadId: 'source',
      thread: idleThread('destination'),
      text: 'Check the tests',
    }
    assert.deepEqual(await turnHost.threadPrompt(promptCommand), {
      ok: false,
      error: 'Open the desktop window to send a prompt.',
    })

    // With one, the window sends it and the host turn gets the window's answer.
    turnHost.handle({ t: 'attach' }, peer.client)
    const sent = turnHost.threadPrompt(promptCommand)
    await until(() => broadcast.some((message) => message.t === 'thread-prompt'), 'the prompt')
    const prompt = broadcast.find((message) => message.t === 'thread-prompt')
    assert.ok(prompt?.t === 'thread-prompt')
    turnHost.handle(
      { t: 'thread-prompt-answer', id: prompt.id, result: { ok: true, queued: true } },
      peer.client,
    )
    assert.deepEqual(await sent, { ok: true, queued: true })

    // A Stop for a thread with no host turn stops the turn its agent started itself.
    turnHost.handle({ t: 'stop', threadId: 'nobody' }, peer.client)
    turnHost.handle({ t: 'stop', threadId: 'nobody', reason: 'quit' }, peer.client)
    assert.deepEqual(stoppedAgents, ['nobody'])
    // A quit with nothing running says so, even when the agents could not be stopped.
    turnHost.handle({ t: 'stop-all', reason: 'quit' }, peer.client)
    await until(() => peer.sent.some((message) => message.t === 'stopped-all'), 'stopped-all')
    assert.ok(logged.some((line) => line.includes('agents gone')))
    turnHost.dispose()
  })

  it("runs a schedule's turn into the sink it was given, holding the thread meanwhile", async () => {
    await saveProjectThread('p1', idleThread('sched'))
    const { host: turnHost, broadcast } = host({ dispatcher: inWorktree })
    const chunks: string[] = []
    let claims = 0
    const run = turnHost.runScheduledTurn(
      {
        projectId: 'p1',
        threadId: 'sched',
        payload: { userContent: 'Hello', invokedSkills: [], priorTodos: [] },
      },
      { emit: (_threadId, chunk) => chunks.push(chunk.type) },
      () => {
        claims += 1
        return Promise.resolve(true)
      },
    )
    assert.equal(turnHost.runsThread('p1', 'sched'), true)
    await assert.rejects(
      turnHost.runScheduledTurn(
        {
          projectId: 'p1',
          threadId: 'sched',
          payload: { userContent: 'Again', invokedSkills: [], priorTodos: [] },
        },
        { emit: () => undefined },
        () => Promise.resolve(true),
      ),
      /busy|another/i,
    )
    assert.equal(await run, true)
    assert.equal(claims, 1, 'the run claimed its one-use grant')
    assert.equal(turnHost.runsThread('p1', 'sched'), false)
    assert.ok(chunks.length > 0, 'the stream went to the sink')
    assert.ok(broadcast.some((m) => m.t === 'taken' && m.threadId === 'sched'))
    turnHost.dispose()
  })

  it("writes a phone's message only once it holds the thread, and leaves a held thread alone", async () => {
    await saveProjectThread('p1', idleThread('phone'))
    const { host: turnHost } = host()
    const request = {
      projectId: 'p1',
      threadId: 'phone',
      payload: { userContent: 'Hello', invokedSkills: [], priorTodos: [] },
    }
    const order: string[] = []
    const run = turnHost.runPhoneTurn(request, { emit: () => undefined }, () => {
      order.push(turnHost.runsThread('p1', 'phone') ? 'held' : 'free')
      return Promise.resolve(true)
    })
    const second = await turnHost.runPhoneTurn(request, { emit: () => undefined }, () => {
      order.push('second')
      return Promise.resolve(true)
    })
    assert.equal(second, 'busy')
    assert.equal(await run, 'ran')
    assert.deepEqual(order, ['held'])
    assert.equal(turnHost.runsThread('p1', 'phone'), false)
    turnHost.dispose()
  })

  it("leaves a phone's message unwritten while another process holds the thread", async () => {
    await saveProjectThread('p1', idleThread('phone-held'))
    const { host: turnHost } = host()
    const result = await turnHost.runPhoneTurn(
      {
        projectId: 'p1',
        threadId: 'phone-held',
        payload: { userContent: 'Hello', invokedSkills: [], priorTodos: [] },
      },
      { emit: () => undefined },
      () => Promise.resolve(false),
    )
    assert.equal(result, 'busy')
    assert.equal(turnHost.runsThread('p1', 'phone-held'), false, 'the thread is let go')
    turnHost.dispose()
  })

  it('keeps a retiring host up while a phone message waits', (context) => {
    let idle = 0
    let waiting = true
    const { host: turnHost } = host({ onIdle: () => (idle += 1), pendingWork: () => waiting })
    context.mock.timers.enable({ apis: ['setTimeout'] })
    turnHost.retire()
    context.mock.timers.tick(60_000)
    assert.equal(idle, 0)
    waiting = false
    context.mock.timers.tick(5_000)
    assert.equal(idle, 1)
    turnHost.dispose()
  })

  it('runs nothing for a scheduled turn whose grant cannot be claimed', async () => {
    await saveProjectThread('p1', idleThread('sched-unclaimed'))
    const { host: turnHost } = host({ dispatcher: inWorktree })
    const chunks: string[] = []
    const accepted = await turnHost.runScheduledTurn(
      {
        projectId: 'p1',
        threadId: 'sched-unclaimed',
        payload: { userContent: 'Hello', invokedSkills: [], priorTodos: [] },
      },
      { emit: (_threadId, chunk) => chunks.push(chunk.type) },
      () => Promise.resolve(false),
    )
    assert.equal(accepted, false)
    assert.deepEqual(chunks, [], 'a run that could not claim its grant streams nothing')
    assert.equal(turnHost.runsThread('p1', 'sched-unclaimed'), false)
    turnHost.dispose()
  })

  it("refuses a scheduled run's background command while no app is attached", async () => {
    await saveProjectThread('p1', idleThread('sched-bg'))
    const { host: turnHost } = host({ dispatcher: inWorktree })
    const run = turnHost.runScheduledTurn(
      {
        projectId: 'p1',
        threadId: 'sched-bg',
        payload: { userContent: 'Hello', invokedSkills: [], priorTodos: [] },
      },
      { emit: () => undefined },
      () => Promise.resolve(true),
    )
    await assert.rejects(
      turnHost.tasks.background.adoptRunning(commandInput('sched-bg'), 'bg-1'),
      /while Copse is closed/,
    )
    assert.deepEqual(turnHost.tasks.background.list('p1'), [])
    // Another thread's command, not a scheduled run's, is still recorded.
    const other = await turnHost.tasks.background.adoptRunning(commandInput('t1'), 'bg-2')
    assert.equal(other.state, 'running')
    await run
    turnHost.dispose()
  })

  it("records a scheduled run's background command while an app is attached", async () => {
    await saveProjectThread('p1', idleThread('sched-open'))
    const { host: turnHost } = host({ dispatcher: inWorktree })
    const open = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, open.client)
    turnHost.handle({ t: 'attach' }, open.client)
    const run = turnHost.runScheduledTurn(
      {
        projectId: 'p1',
        threadId: 'sched-open',
        payload: { userContent: 'Hello', invokedSkills: [], priorTodos: [] },
      },
      { emit: () => undefined },
      () => Promise.resolve(true),
    )
    const task = await turnHost.tasks.background.adoptRunning(commandInput('sched-open'), 'bg-1')
    assert.equal(task.state, 'running')
    await run
    turnHost.dispose()
  })

  it('stops its background commands on a quit that keeps no turns', async () => {
    const { host: turnHost } = host()
    const task = await turnHost.tasks.background.adoptRunning(commandInput('t1'), 'bg-quit')
    const quitting = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, quitting.client)
    turnHost.handle({ t: 'attach' }, quitting.client)
    turnHost.handle({ t: 'stop-all', reason: 'quit' }, quitting.client)
    await until(() => quitting.sent.some((m) => m.t === 'stopped-all'), 'stopped-all')
    assert.equal(turnHost.tasks.background.get('p1', task.taskId)?.state, 'cancelled')
    turnHost.dispose()
  })

  it('refuses background commands on a host that may not keep them', async () => {
    const { host: turnHost } = host({ backgroundCommandsRefused: 'Not on an SSH host yet.' })
    await assert.rejects(
      turnHost.tasks.background.adoptRunning(commandInput('t1'), 'bg-1'),
      /Not on an SSH host yet/,
    )
    assert.deepEqual(turnHost.tasks.background.list('p1'), [])
    turnHost.dispose()
  })

  it('records and settles its background tasks itself, and shows them to each app that attaches', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    let idle = 0
    const { host: turnHost, broadcast } = host({ idleMs: 1_000, onIdle: () => (idle += 1) })
    const background = turnHost.tasks.background

    // No app attached: the host records the command, and stays up for it.
    turnHost.left()
    const task = await background.adoptRunning(commandInput('t1'), 'bg-1')
    assert.equal(task.state, 'running')
    context.mock.timers.tick(5_000)
    assert.equal(idle, 0, 'a running background task keeps the host up')

    // It ends with no app attached: settled here, with nothing left for an app.
    assert.equal((await background.completeExternal('p1', task.taskId))?.state, 'completed')
    // One that fails with no app attached stays to be shown.
    const failing = await background.adoptRunning(commandInput('t1'), 'bg-fails')
    assert.equal((await background.failExternal('p1', failing.taskId, 'exit 1'))?.state, 'failed')

    // Another is still running when an app attaches.
    const still = await background.adoptRunning(commandInput('t1'), 'bg-still')

    // The app gets the unfinished and failed ones before it counts itself connected.
    const first = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, first.client)
    turnHost.handle({ t: 'attach' }, first.client)
    await until(() => first.sent.some((m) => m.t === 'attached'), 'attached')
    const tasksAt = first.sent.findIndex((m) => m.t === 'tasks')
    const snapshot = first.sent[tasksAt]
    assert.ok(snapshot?.t === 'tasks')
    assert.ok(tasksAt < first.sent.findIndex((m) => m.t === 'attached'))
    assert.deepEqual(
      snapshot.tasks.map((t) => [t.taskId, t.state]),
      [
        [failing.taskId, 'failed'],
        [still.taskId, 'running'],
      ],
    )
    assert.equal(first.sent.filter((m) => m.t === 'task-call').length, 0, 'nothing asked of it')

    // A command started now reaches it as a change; the Background tasks
    // control then cancels it.
    const second = await background.adoptRunning(commandInput('t1'), 'bg-2')
    // Every attached app hears of each change.
    await until(
      () => broadcast.some((m) => m.t === 'task' && m.task.taskId === second.taskId),
      'the new task',
    )
    turnHost.handle(
      { t: 'task-op', id: 'op-1', op: 'cancel', projectId: 'p1', taskId: second.taskId },
      first.client,
    )
    await until(() => first.sent.some((m) => m.t === 'task-op-answer'), 'the cancel')
    const answer = first.sent.find((m) => m.t === 'task-op-answer')
    assert.ok(answer?.t === 'task-op-answer')
    assert.equal(answer.task?.state, 'cancelled')
    assert.equal(background.get('p1', second.taskId)?.state, 'cancelled')

    // A task it does not hold answers null.
    turnHost.handle(
      { t: 'task-op', id: 'op-2', op: 'cancel', projectId: 'p1', taskId: 'unknown' },
      first.client,
    )
    await until(
      () => first.sent.some((m) => m.t === 'task-op-answer' && m.id === 'op-2'),
      'the unknown cancel',
    )
    const unknown = first.sent.find((m) => m.t === 'task-op-answer' && m.id === 'op-2')
    assert.ok(unknown?.t === 'task-op-answer')
    assert.equal(unknown.task, null)

    await background.completeExternal('p1', still.taskId)
    turnHost.left()
    context.mock.timers.tick(1_000)
    assert.equal(idle, 1, 'nothing left running: it goes idle')
    turnHost.dispose()
  })

  it('stays up for the schedules it runs with no app attached', (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    let idle = 0
    let holding = true
    const { host: turnHost } = host({
      idleMs: 1_000,
      onIdle: () => (idle += 1),
      holdsUp: () => holding,
    })
    turnHost.left()
    context.mock.timers.tick(5_000)
    assert.equal(idle, 0)
    holding = false
    context.mock.timers.tick(1_000)
    assert.equal(idle, 1)
    turnHost.dispose()
  })

  it('goes idle only with no turn and no app attached', (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] })
    let idle = 0
    const { host: turnHost } = host({ idleMs: 1_000, onIdle: () => (idle += 1) })
    const peer = app()
    turnHost.handle({ t: 'hello', version: VERSION, protocol: 2 }, peer.client)
    turnHost.handle({ t: 'attach' }, peer.client)
    assert.equal(peer.joined(), true)
    context.mock.timers.tick(5_000)
    assert.equal(idle, 0, 'an attached app keeps the host up')
    turnHost.left()
    context.mock.timers.tick(999)
    assert.equal(idle, 0)
    context.mock.timers.tick(1)
    assert.equal(idle, 1)
    turnHost.dispose()
  })
})
