import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, it } from 'node:test'
import type { Thread } from '@shared/types/thread.ts'
import type { HostDispatchRecord } from './host-dispatch-record.ts'
import {
  TURN_HOST_PROTOCOL,
  type AppToHost,
  type HostToApp,
  type TurnHostConnection,
} from './turn-host-protocol.ts'
import { TurnHostLink, type TurnHostLinkDependencies } from './turn-host-link.ts'
import type { LocalLineFailure } from '../local-socket.ts'
import { createAutomationBudget } from '../automations/automation-budget.ts'
import type { TurnNeeds, WorkerCapabilities } from '../worker-protocol/worker-capabilities.ts'
import type { ReviewedTurn } from './reviewed-turn.ts'
import { TurnRefusedInWindow } from '@shared/turn-refused-in-window.ts'
import { AgentTurnBusyError } from '@shared/agent-turn-busy.ts'
import { GuardedYoloRegistry } from '../security/guarded-yolo.ts'

/** What main's protected review decided, for a prompt with no history or plan. */
const reviewed = (content: string): ReviewedTurn => ({ content, history: [], plan: null })

const childThread: Thread = {
  id: 'child',
  title: 'Build checks',
  status: 'idle',
  model: 'claude-sonnet-4-6',
  messages: [],
  usage: { inputTokens: 0, outputTokens: 0 },
  createdAt: 0,
  updatedAt: 0,
}

const VERSION = '1.0.0'

/**
 * A scripted host. Each connection it accepts records what the app sends and
 * answers through `respond`; `drop` ends the current line as a crash would.
 */
class FakeHost {
  sent: AppToHost[] = []
  connections = 0
  reachable = true
  pid = 4242
  version = VERSION
  protocol = TURN_HOST_PROTOCOL
  capabilities: WorkerCapabilities | undefined = {
    roles: ['turns'],
    models: { chatgptPlan: false, externalAgents: false, remoteAgents: false },
    pluginRuntimes: false,
    sandbox: true,
    browserTools: false,
  }
  respond: (message: AppToHost, reply: (message: HostToApp) => void) => void = () => undefined
  /** Ends its answer to `attach` with `attached`, as a host does. */
  answersAttach = true
  private current: { onClose: () => void; open: boolean } | null = null
  private listener: ((message: HostToApp) => void) | null = null

  /** Why a connect finds nothing while it is unreachable. */
  failure: LocalLineFailure = 'nobody-listening'
  connect: TurnHostLinkDependencies['connect'] = (onMessage, onClose, onFailed) => {
    if (!this.reachable) {
      onFailed?.(this.failure)
      return Promise.resolve(null)
    }
    this.connections += 1
    const line = { onClose, open: true }
    this.current = line
    this.listener = onMessage
    const connection: TurnHostConnection = {
      send: (message) => {
        if (!line.open) return
        this.sent.push(message)
        if (message.t === 'hello') {
          queueMicrotask(() => {
            onMessage({
              t: 'hello',
              version: this.version,
              protocol: this.protocol,
              pid: this.pid,
              capabilities: this.capabilities,
            })
          })
          return
        }
        if (message.t === 'attach' && this.answersAttach) {
          queueMicrotask(() => {
            if (line.open) onMessage({ t: 'attached' })
          })
        }
        this.respond(message, (reply) => {
          queueMicrotask(() => {
            if (line.open) onMessage(reply)
          })
        })
      },
      close: () => {
        line.open = false
      },
    }
    return Promise.resolve(connection)
  }

  /** Say something unprompted, as the host does for a turn's prompt. */
  say(message: HostToApp): void {
    const line = this.current
    if (line?.open) this.listener?.(message)
  }

  drop(): void {
    const line = this.current
    if (!line?.open) return
    line.open = false
    line.onClose()
  }
}

function link(
  host: FakeHost,
  overrides: Partial<TurnHostLinkDependencies> = {},
): { link: TurnHostLink; uncertain: string[]; taken: string[] } {
  const uncertain: string[] = []
  const taken: string[] = []
  return {
    link: new TurnHostLink({
      version: VERSION,
      connect: host.connect,
      readRecord: () => Promise.resolve(null),
      isAlive: () => true,
      settleUncertain: (_projectId, threadId): Promise<void> => {
        uncertain.push(threadId)
        return Promise.resolve()
      },
      onThreadTaken: (_projectId, threadId) => taken.push(threadId),
      createId: () => 'op-1',
      ...overrides,
    }),
    uncertain,
    taken,
  }
}

/** A turn on Copse's own loop that needs nothing beyond it. */
const PLAIN: TurnNeeds = {
  model: 'claude-sonnet-4-6',
  pluginRuntimes: false,
  sandbox: false,
  browserTools: false,
}

const dispatched = (host: FakeHost): number => host.sent.filter((m) => m.t === 'dispatch').length

describe('TurnHostLink', () => {
  it('runs a turn in the host and resolves once it ends', async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t !== 'dispatch') return
      reply({ t: 'accepted', id: message.id, threadId: message.threadId })
      reply({ t: 'ended', id: message.id, threadId: message.threadId })
    }
    const { link: line, taken } = link(host)
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'host')
    assert.deepEqual(taken, ['t1'])
    assert.deepEqual(line.runningThreadIds(), [])
  })

  it("lets the app's own agent go before the host runs an external agent's turn", async () => {
    const host = new FakeHost()
    host.capabilities = {
      roles: ['turns'],
      models: { chatgptPlan: false, externalAgents: true, remoteAgents: false },
      pluginRuntimes: false,
      sandbox: true,
      browserTools: false,
    }
    host.respond = (message, reply): void => {
      if (message.t !== 'dispatch') return
      reply({ t: 'accepted', id: message.id, threadId: message.threadId })
      reply({ t: 'ended', id: message.id, threadId: message.threadId })
    }
    const asked: string[] = []
    let idleHere = false
    const { link: line } = link(host, {
      releaseLocalAgent: (threadId) => {
        asked.push(threadId)
        return Promise.resolve(idleHere)
      },
    })
    const acp: TurnNeeds = {
      model: 'acp:codex',
      pluginRuntimes: false,
      sandbox: false,
      browserTools: false,
    }
    // Still at work here (a turn it started itself): the turn stays here too.
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), acp), 'app')
    assert.equal(dispatched(host), 0)
    idleHere = true
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), acp), 'host')
    // A turn on Copse's own loop has no agent to let go.
    assert.equal(await line.run('p1', 't2', 'Hello', reviewed('Hello'), PLAIN), 'host')
    assert.deepEqual(asked, ['t1', 't1'])
  })

  it('asks the host to let a thread agent go, and counts silence as busy', async (context) => {
    const host = new FakeHost()
    const { link: line } = link(host, { releaseTimeoutMs: 1_000 })
    // No host answers: none holds the agent.
    host.reachable = false
    assert.equal(await line.releaseAgent('t1'), true)
    assert.equal(line.stop('t1'), false)
    // A host that hosts no external agents holds none either.
    host.reachable = true
    assert.equal(await line.releaseAgent('t1'), true)
    assert.ok(!host.sent.some((m) => m.t === 'release-agent'))
    host.drop()
    host.capabilities = {
      roles: ['turns'],
      models: { chatgptPlan: false, externalAgents: true, remoteAgents: false },
      pluginRuntimes: false,
      sandbox: true,
      browserTools: false,
    }
    let busy = false
    host.respond = (message, reply): void => {
      if (message.t === 'release-agent' && !busy)
        reply({ t: 'agent-released', id: message.id, released: true })
    }
    assert.equal(await line.releaseAgent('t1'), true)
    busy = true
    context.mock.timers.enable({ apis: ['setTimeout'] })
    const silent = line.releaseAgent('t1')
    context.mock.timers.tick(1_000)
    assert.equal(await silent, false)
    // A line lost while it waits: the host may live on, so the agent may too.
    context.mock.timers.reset()
    const lost = line.releaseAgent('t1')
    host.drop()
    assert.equal(await lost, false)
  })

  it('tells a host of another version of a Stop too', async () => {
    const host = new FakeHost()
    const { link: line } = link(host, { version: '9.9.9' })
    assert.equal(await line.ensureConnected(), false)
    assert.equal(line.stop('t1'), true)
    assert.ok(host.sent.some((m) => m.t === 'stop' && m.threadId === 't1'))
  })

  it("lets this app's agent go when the host starts a turn of the thread itself", async () => {
    const host = new FakeHost()
    let idle = false
    const { link: line } = link(host, { releaseLocalAgent: () => Promise.resolve(idle) })
    assert.equal(await line.ensureConnected(), true)
    host.say({ t: 'release-agent', id: 'r1', threadId: 't1' })
    idle = true
    host.say({ t: 'release-agent', id: 'r2', threadId: 't1' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(
      host.sent.filter((m) => m.t === 'agent-released'),
      [
        { t: 'agent-released', id: 'r1', released: false },
        { t: 'agent-released', id: 'r2', released: true },
      ],
    )
  })

  it('tells the host of a Stop for a thread it is not running a turn of', async () => {
    const host = new FakeHost()
    const { link: line } = link(host)
    assert.equal(await line.ensureConnected(), true)
    assert.equal(line.stop('t9'), true)
    assert.ok(host.sent.some((m) => m.t === 'stop' && m.threadId === 't9'))
  })

  it('runs a turn in the app when the host said it cannot run what the turn needs', async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t !== 'dispatch') return
      reply({ t: 'accepted', id: message.id, threadId: message.threadId })
      reply({ t: 'ended', id: message.id, threadId: message.threadId })
    }
    const logged: string[] = []
    const { link: line } = link(host, { log: (entry) => logged.push(entry) })
    const plain: TurnNeeds = {
      model: 'claude-sonnet-4-6',
      pluginRuntimes: false,
      sandbox: true,
      browserTools: false,
    }
    assert.equal(
      await line.run('p1', 't1', 'Hello', reviewed('Hello'), { ...plain, pluginRuntimes: true }),
      'app',
    )
    assert.equal(
      await line.run('p1', 't1', 'Hello', reviewed('Hello'), { ...plain, model: 'acp:codex' }),
      'app',
    )
    assert.equal(dispatched(host), 0)
    assert.match(logged.join('\n'), /plugin runtimes/)
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), plain), 'host')
    assert.equal(dispatched(host), 1)
  })

  it('keeps a thread with a model allowance in the app, where calls reserve against it', async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t !== 'dispatch') return
      reply({ t: 'accepted', id: message.id, threadId: message.threadId })
      reply({ t: 'ended', id: message.id, threadId: message.threadId })
    }
    const threadId = randomUUID()
    await createAutomationBudget('turn-host-link-tests', threadId, 1)
    const logged: string[] = []
    const { link: line } = link(host, { log: (entry) => logged.push(entry) })
    assert.equal(
      await line.run('turn-host-link-tests', threadId, 'Hello', reviewed('Hello'), PLAIN),
      'app',
    )
    assert.equal(dispatched(host), 0)
    assert.match(logged.join('\n'), /model allowance/)
    assert.equal(
      await line.run('turn-host-link-tests', randomUUID(), 'Hello', reviewed('Hello'), PLAIN),
      'host',
    )
  })

  it('sends a host that said nothing about itself no turn that names its needs', async () => {
    const host = new FakeHost()
    host.capabilities = undefined
    const { link: line } = link(host)
    const needs: TurnNeeds = {
      model: undefined,
      pluginRuntimes: false,
      sandbox: false,
      browserTools: false,
    }
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), needs), 'app')
    assert.equal(dispatched(host), 0)
  })

  it('stops host turns for a quit and waits for them to end', async () => {
    const host = new FakeHost()
    let endTurn = (): void => undefined
    const dispatchedTurn = Promise.withResolvers<undefined>()
    host.respond = (message, reply): void => {
      if (message.t === 'dispatch') {
        reply({ t: 'accepted', id: message.id, threadId: message.threadId })
        dispatchedTurn.resolve(undefined)
        endTurn = (): void => {
          reply({ t: 'ended', id: message.id, threadId: message.threadId })
        }
      }
      if (message.t === 'stop-all') {
        endTurn()
        reply({ t: 'stopped-all' })
      }
    }
    const { link: line } = link(host)
    const placed = line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN)
    await dispatchedTurn.promise
    await line.stopAllForQuit(60_000)
    assert.deepEqual(
      host.sent.filter((m) => m.t === 'stop-all'),
      [{ t: 'stop-all', reason: 'quit' }],
    )
    assert.equal(await placed, 'host')
    assert.deepEqual(line.runningThreadIds(), [])
  })

  it("waits for a quit to stop the host's own turns too, not only the ones it sent", async () => {
    const host = new FakeHost()
    let drained = (): void => undefined
    host.respond = (message, reply): void => {
      if (message.t === 'stop-all')
        drained = (): void => {
          reply({ t: 'stopped-all' })
        }
    }
    const { link: line } = link(host)
    assert.ok(await line.ensureConnected())
    let stopped = false
    const quit = line.stopAllForQuit(60_000).then(() => {
      stopped = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(stopped, false, 'a wake the host began is still ending')
    drained()
    await quit
    assert.equal(stopped, true)
  })

  it('is connected once the host has handed over what it kept, not at hello', async () => {
    const host = new FakeHost()
    host.answersAttach = false
    const applied: string[] = []
    const kept = Promise.withResolvers<undefined>()
    let sayAttached = (): void => undefined
    host.respond = (message, reply): void => {
      if (message.t !== 'attach') return
      reply({ t: 'store-write', store: 'config', changes: [{ key: 'a', value: 1 }] })
      sayAttached = (): void => {
        reply({ t: 'attached' })
      }
    }
    const { link: line } = link(host, {
      applyStoreWrite: (message) => {
        applied.push(message.store)
        kept.resolve(undefined)
      },
    })
    let connected = false
    const connecting = line.ensureConnected().then((up) => {
      connected = up
    })
    await kept.promise
    // Every pending callback runs first, so a link that did not wait would be connected.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(connected, false, 'still waiting for the end of the handover')
    sayAttached()
    await connecting
    assert.equal(connected, true)
    assert.deepEqual(applied, ['config'])
  })

  it('stays connected to a host that never ends its handover', async () => {
    const host = new FakeHost()
    host.answersAttach = false
    const { link: line } = link(host, { helloTimeoutMs: 5 })
    assert.equal(await line.ensureConnected(), true)
    assert.equal(line.ready, true)
  })

  it('gives up on a host that never says hello', async () => {
    const host = new FakeHost()
    const connect = host.connect
    // It takes the line and never answers.
    const silentConnect: TurnHostLinkDependencies['connect'] = (_onMessage, onClose) =>
      connect(() => undefined, onClose)
    host.connect = silentConnect
    const { link: line } = link(host, { connect: host.connect, helloTimeoutMs: 5 })
    assert.equal(await line.ensureConnected(), false)
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'app')
  })

  it('answers a task call it carried out after the line dropped, without a second run', async () => {
    const host = new FakeHost()
    const calls = Promise.withResolvers<undefined>()
    let runs = 0
    const result = Promise.withResolvers<{ task: null }>()
    const { link: line } = link(host, {
      callTaskSupervisor: () => {
        runs += 1
        calls.resolve(undefined)
        return result.promise
      },
    })
    assert.ok(await line.ensureConnected())
    const call = {
      t: 'task-call' as const,
      id: 'call-1',
      projectId: 'p1',
      threadId: 't1',
      call: { op: 'cancel' as const, projectId: 'p1', taskId: 'task-1' },
    }
    host.say(call)
    await calls.promise
    host.drop()
    result.resolve({ task: null })
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(await line.ensureConnected())
    host.say(call)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(runs, 1, 'carried out once')
    assert.deepEqual(host.sent.filter((m) => m.t === 'task-call-answer').at(-1), {
      t: 'task-call-answer',
      id: 'call-1',
      result: { task: null },
    })
  })

  it('hands a refused turn back to the app', async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t === 'dispatch')
        reply({ t: 'refused', id: message.id, threadId: message.threadId, reason: 'no' })
    }
    const { link: line } = link(host)
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'app')
  })

  it('runs in the app when no host answers', async () => {
    const host = new FakeHost()
    host.reachable = false
    const { link: line } = link(host)
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'app')
    assert.equal(dispatched(host), 0)
  })

  it('never reruns a turn the host finished after the line dropped', async () => {
    const host = new FakeHost()
    let ran = 0
    host.respond = (message, reply): void => {
      if (message.t === 'dispatch') {
        ran += 1
        reply({ t: 'accepted', id: message.id, threadId: message.threadId })
        // The line drops before `ended` arrives; the host finishes anyway.
        queueMicrotask(() => {
          host.drop()
        })
      }
      if (message.t === 'status') reply({ t: 'status', id: message.id, state: 'ended' })
    }
    const { link: line } = link(host)
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'host')
    assert.equal(ran, 1)
    assert.equal(host.connections, 2, 'the app reconnected to ask')
  })

  it('never reruns a turn whose host was killed after taking it', async () => {
    const host = new FakeHost()
    const record: HostDispatchRecord = { operationId: 'op-1', state: 'claimed', at: 1 }
    host.respond = (message, reply): void => {
      if (message.t !== 'dispatch') return
      reply({ t: 'accepted', id: message.id, threadId: message.threadId })
      queueMicrotask(() => {
        // Killed mid-turn: the line drops and nothing answers any more.
        host.reachable = false
        host.drop()
      })
    }
    const { link: line, uncertain } = link(host, {
      readRecord: () => Promise.resolve(record),
      isAlive: () => false,
    })
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'host')
    assert.equal(dispatched(host), 1)
    assert.deepEqual(uncertain, [], 'the follower settles it from the abandoned lease')
  })

  it('runs in the app a turn a dead host never claimed', async () => {
    const host = new FakeHost()
    host.respond = (message): void => {
      if (message.t !== 'dispatch') return
      queueMicrotask(() => {
        host.reachable = false
        host.drop()
      })
    }
    const { link: line } = link(host, { isAlive: () => false })
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'app')
  })

  it('leaves a turn it cannot place to the user rather than running it', async () => {
    const host = new FakeHost()
    host.respond = (message): void => {
      if (message.t !== 'dispatch') return
      queueMicrotask(() => {
        host.reachable = false
        host.drop()
      })
    }
    // No record, but the host process is still alive: it may yet have claimed it.
    const { link: line, uncertain } = link(host, { isAlive: () => true })
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'host')
    assert.deepEqual(uncertain, ['t1'])
  })

  it('sends no turns to a host of another version', async () => {
    const host = new FakeHost()
    const { link: line } = link(host, { version: '2.0.0' })
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'app')
    assert.equal(dispatched(host), 0)
  })

  it("puts a host turn's prompt to the user once, and sends the answer back", async () => {
    const host = new FakeHost()
    const asked: string[] = []
    let answer = (_approved: boolean): void => undefined
    const { link: line } = link(host, {
      askUser: (prompt) =>
        new Promise((resolve) => {
          asked.push(prompt.threadId)
          answer = (approved): void => {
            resolve({ approved, remember: false })
          }
        }),
    })
    assert.ok(await line.ensureConnected())
    const prompt = {
      t: 'approval' as const,
      id: 'a1',
      projectId: 'p1',
      threadId: 't1',
      request: { title: 'Run ls?', body: 'ls', type: 'shell' as const },
    }
    host.say(prompt)
    // Asked again on attach while it still shows: one prompt, not two.
    host.say(prompt)
    assert.deepEqual(asked, ['t1'])
    answer(true)
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve)
    })
    await Promise.resolve()
    assert.deepEqual(
      host.sent.filter((m) => m.t === 'approval-answer'),
      [{ t: 'approval-answer', id: 'a1', response: { approved: true, remember: false } }],
    )
  })

  it('answers an approval it could not ask as unanswered, not as the user denying it', async () => {
    const host = new FakeHost()
    const { link: line } = link(host, {
      askUser: () => Promise.reject(new Error('no window')),
    })
    assert.ok(await line.ensureConnected())
    host.say({
      t: 'approval',
      id: 'a9',
      projectId: 'p1',
      threadId: 't1',
      request: { title: 'Run ls?', body: 'ls', type: 'shell' },
    })
    for (let i = 0; i < 5; i++) await Promise.resolve()
    assert.deepEqual(
      host.sent.filter((m) => m.t === 'approval-answer'),
      [
        {
          t: 'approval-answer',
          id: 'a9',
          response: { approved: false, remember: false, resolution: 'unavailable' },
        },
      ],
    )
  })

  it('leaves an approval with the host when the window closes under it', async () => {
    const host = new FakeHost()
    const { link: line } = link(host, {
      askUser: () =>
        Promise.resolve({ approved: false, remember: false, resolution: 'window-closed' as const }),
    })
    assert.ok(await line.ensureConnected())
    host.say({
      t: 'approval',
      id: 'a8',
      projectId: 'p1',
      threadId: 't1',
      request: { title: 'Run ls?', body: 'ls', type: 'shell' },
    })
    for (let i = 0; i < 5; i++) await Promise.resolve()
    assert.deepEqual(
      host.sent.filter((m) => m.t === 'approval-answer'),
      [],
    )
  })

  it('takes a prompt down when the host no longer needs it, and sends nothing', async () => {
    const host = new FakeHost()
    let aborted = false
    const { link: line } = link(host, {
      askUser: (_prompt, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true
            resolve({ approved: false, remember: false })
          })
        }),
    })
    assert.ok(await line.ensureConnected())
    host.say({
      t: 'approval',
      id: 'a2',
      projectId: 'p1',
      threadId: 't1',
      request: { title: 'Run ls?', body: 'ls', type: 'shell' },
    })
    host.say({ t: 'approval-cancel', id: 'a2' })
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(aborted, true)
    assert.equal(host.sent.filter((m) => m.t === 'approval-answer').length, 0)
  })

  it('sends a staged edit to the diff panel and an SSH question to its dialog', async () => {
    const host = new FakeHost()
    const { link: line } = link(host, {
      reviewDiff: () => Promise.resolve(true),
      askSsh: () => Promise.resolve({ value: 'yes' }),
    })
    assert.ok(await line.ensureConnected())
    host.say({
      t: 'review-diff',
      id: 'd1',
      projectId: 'p1',
      threadId: 't1',
      entry: { path: 'a.txt', before: 'a', after: 'b', language: 'plaintext' },
    })
    host.say({
      t: 'ssh-prompt',
      id: 's1',
      projectId: 'p1',
      threadId: 't1',
      request: { prompt: 'Continue connecting?', kind: 'confirm' },
    })
    // An approval with nothing to show it stays with the host.
    host.say({
      t: 'approval',
      id: 'a1',
      projectId: 'p1',
      threadId: 't1',
      request: { title: 'Run ls?', body: 'ls', type: 'shell' },
    })
    for (let i = 0; i < 4; i++) await Promise.resolve()
    assert.deepEqual(
      host.sent.filter((m) => m.t.endsWith('-answer')),
      [
        { t: 'review-diff-answer', id: 'd1', approved: true },
        { t: 'ssh-prompt-answer', id: 's1', response: { value: 'yes' } },
      ],
    )
  })

  it('runs a scripted scenario operation in the host, and gives up when the line drops', async () => {
    const host = new FakeHost()
    const status = {
      complete: false,
      turn: 0,
      response: 1,
      waitingFor: 'hold',
      cancelledTurns: 0,
      errors: [],
    }
    host.respond = (message, reply): void => {
      if (message.t !== 'test-scenario') return
      if (message.op.kind === 'status') reply({ t: 'test-scenario-result', id: message.id, status })
      else
        queueMicrotask(() => {
          host.drop()
        })
    }
    const { link: line } = link(host)
    assert.deepEqual(await line.testScenario({ kind: 'status', scenarioId: 's1' }), { status })
    assert.equal(await line.testScenario({ kind: 'clear' }), null)
    host.reachable = false
    assert.equal(await line.testScenario({ kind: 'clear' }), null, 'no host, no answer')
  })

  it("lists the host's commands for the Process Manager, without starting a host", async () => {
    const host = new FakeHost()
    const command = {
      pid: 777,
      label: 'sleep 45',
      type: 'Command' as const,
      threadId: 't1',
      projectId: 'p1',
    }
    let answers = true
    host.respond = (message, reply): void => {
      if (message.t === 'processes' && answers)
        reply({ t: 'processes-result', id: message.id, processes: [command] })
    }
    const { link: line } = link(host)
    assert.deepEqual(await line.processes(), [])
    assert.equal(host.connections, 0, 'asking started no host')
    assert.ok(await line.ensureConnected())
    assert.deepEqual(await line.processes(), [command])
    answers = false
    assert.deepEqual(await line.processes(5), [], 'a host that does not answer lists nothing')
  })

  it("asks the host about one of its commands, by the command's thread", async () => {
    const host = new FakeHost()
    const asked: AppToHost[] = []
    host.respond = (message, reply): void => {
      if (message.t !== 'process') return
      asked.push(message)
      reply({ t: 'process-result', id: message.id, ok: message.op === 'alive' })
    }
    const { link: line } = link(host)
    assert.ok(await line.ensureConnected())
    const owner = { projectId: 'p1', threadId: 't1' }
    const alive = await line.process('alive', 'proc-1', owner)
    assert.equal(alive?.t, 'process-result')
    assert.equal(alive.ok, true)
    assert.equal((await line.process('stop', 'proc-1', owner))?.ok, false)
    assert.deepEqual(
      asked.map(
        (message) => message.t === 'process' && [message.op, message.processId, message.threadId],
      ),
      [
        ['alive', 'proc-1', 't1'],
        ['stop', 'proc-1', 't1'],
      ],
    )
  })

  it('asks a host of another version, still on the line, about its own commands', async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t === 'process') reply({ t: 'process-result', id: message.id, ok: true })
    }
    // An update: the host still running is the old version, retiring.
    const { link: line } = link(host, { version: '2.0.0' })
    assert.equal(await line.ensureConnected(), false)
    const owner = { projectId: 'p1', threadId: 't1' }
    assert.equal((await line.process('alive', 'proc-1', owner))?.ok, true)
  })

  it('says when a host of another version has left the line, and only then', async () => {
    const older = new FakeHost()
    const { link: line } = link(older, { version: '2.0.0' })
    let gone = 0
    line.whenOlderHostGone(() => (gone += 1))
    assert.equal(await line.ensureConnected(), false)
    older.drop()
    assert.equal(gone, 1, 'the retired host left: time to reach a host of this version')

    const same = new FakeHost()
    const { link: other } = link(same)
    other.whenOlderHostGone(() => (gone += 1))
    assert.ok(await other.ensureConnected())
    same.drop()
    assert.equal(gone, 1, 'a host of this version dropping is not that')
  })

  it('asks a host that speaks another line nothing', async () => {
    const host = new FakeHost()
    host.protocol = TURN_HOST_PROTOCOL - 1
    host.respond = (message, reply): void => {
      if (message.t === 'process') reply({ t: 'process-result', id: message.id, ok: true })
    }
    const { link: line } = link(host, { version: '2.0.0' })
    assert.equal(await line.ensureConnected(), false)
    assert.equal(await line.process('alive', 'proc-1', { projectId: 'p1', threadId: 't1' }), null)
  })

  it("leaves a host turn's question with the host when no window can answer it", async () => {
    const host = new FakeHost()
    let asked = 0
    const { link: line } = link(host, {
      askQuestions: () => {
        asked += 1
        return Promise.resolve(null)
      },
    })
    assert.ok(await line.ensureConnected())
    const question = {
      t: 'ask-user' as const,
      id: 'q-1',
      projectId: 'p1',
      threadId: 't1',
      request: { questions: [{ question: 'Which branch?' }] },
    }
    host.say(question)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(
      host.sent.filter((m) => m.t === 'ask-user-answer').length,
      0,
      'no blank answer sent',
    )
    host.say(question)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(asked, 2, 'asked again when the host asks again')
  })

  it('refuses each host prompt the app failed to put to the user, and logs why', async () => {
    const host = new FakeHost()
    const logged: string[] = []
    const failed = (): Promise<never> => Promise.reject(new Error('no window'))
    const { link: line } = link(host, {
      log: (line) => logged.push(line),
      askUser: failed,
      reviewDiff: failed,
      askSsh: failed,
      callTaskSupervisor: failed,
      askQuestions: failed,
      sendThreadPrompt: failed,
    })
    assert.ok(await line.ensureConnected())
    const owner = { projectId: 'p1', threadId: 't1' }
    host.say({
      t: 'approval',
      id: 'a1',
      ...owner,
      request: { title: 'Run ls?', body: 'ls', type: 'shell' },
    })
    host.say({
      t: 'review-diff',
      id: 'd1',
      ...owner,
      entry: { path: 'a.txt', before: 'a', after: 'b', language: 'plaintext' },
    })
    host.say({
      t: 'ssh-prompt',
      id: 's1',
      ...owner,
      request: { prompt: 'Continue connecting?', kind: 'confirm' },
    })
    host.say({
      t: 'task-call',
      id: 'c1',
      ...owner,
      call: { op: 'cancel', projectId: 'p1', taskId: 'task-1' },
    })
    host.say({
      t: 'ask-user',
      id: 'q1',
      ...owner,
      request: { questions: [{ question: 'Which branch?' }, { question: 'Why?' }] },
    })
    host.say({
      t: 'thread-prompt',
      id: 'p1',
      ...owner,
      command: { sourceThreadId: 't1', projectId: 'p1', thread: childThread, text: 'Go.' },
    })
    for (let i = 0; i < 8; i++) await Promise.resolve()
    assert.deepEqual(
      host.sent.filter((m) => m.t.endsWith('-answer')),
      [
        {
          t: 'approval-answer',
          id: 'a1',
          response: { approved: false, remember: false, resolution: 'unavailable' },
        },
        { t: 'review-diff-answer', id: 'd1', approved: false },
        { t: 'ssh-prompt-answer', id: 's1', response: { value: '' } },
        {
          t: 'task-call-answer',
          id: 'c1',
          result: { error: 'The app could not record the task.' },
        },
        { t: 'ask-user-answer', id: 'q1', result: { answers: ['', ''], cancelled: true } },
        {
          t: 'thread-prompt-answer',
          id: 'p1',
          result: { ok: false, error: 'The prompt could not be sent.' },
        },
      ],
    )
    assert.equal(logged.filter((entry) => entry.includes('no window')).length, 6)
  })

  it("has this window submit a host turn's prompt to another thread", async () => {
    const host = new FakeHost()
    const answered = Promise.withResolvers<AppToHost>()
    host.respond = (message): void => {
      if (message.t === 'thread-prompt-answer') answered.resolve(message)
    }
    const submitted: string[] = []
    const { link: line } = link(host, {
      sendThreadPrompt: (command) => {
        submitted.push(command.text)
        return Promise.resolve({ ok: true, queued: true })
      },
    })
    assert.ok(await line.ensureConnected())
    const command = {
      sourceThreadId: 't1',
      projectId: 'p1',
      thread: childThread,
      text: 'Check the build.',
    }
    const prompt = {
      t: 'thread-prompt',
      id: 'q1',
      projectId: 'p1',
      threadId: 't1',
      command,
    } as const
    host.say(prompt)
    // Asked again on a re-attach while the first is still out: submitted once.
    host.say(prompt)
    assert.deepEqual(await answered.promise, {
      t: 'thread-prompt-answer',
      id: 'q1',
      result: { ok: true, queued: true },
    })
    assert.deepEqual(submitted, ['Check the build.'])
  })

  it('puts a prompt to the window only once the writes the host made before it are saved', async () => {
    const host = new FakeHost()
    const order: string[] = []
    let finishWrite: () => void = () => undefined
    const { link: line } = link(host, {
      applyStoreWrite: () =>
        new Promise<void>((resolve) => {
          order.push('write started')
          finishWrite = (): void => {
            order.push('write saved')
            resolve()
          }
        }),
      sendThreadPrompt: (command) => {
        order.push(`asked ${command.text}`)
        return Promise.resolve({ ok: true, queued: false })
      },
    })
    assert.ok(await line.ensureConnected())
    const prompt = (id: string, text: string) =>
      ({
        t: 'thread-prompt',
        id,
        projectId: 'p1',
        threadId: 't1',
        command: { sourceThreadId: 't1', projectId: 'p1', thread: childThread, text },
      }) as const
    // A subthread's owner record, then the prompt that the window checks against it.
    host.say({ t: 'store-write', store: 'settings', changes: [{ key: 'k', value: 1 }] })
    host.say(prompt('q1', 'first'))
    // One the host takes down before it was asked is never asked.
    host.say(prompt('q2', 'withdrawn'))
    // A window that attached meanwhile has the host replay both: still one each.
    host.say(prompt('q1', 'first'))
    host.say(prompt('q2', 'withdrawn'))
    host.say({ t: 'approval-cancel', id: 'q2' })
    await settle()
    assert.deepEqual(order, ['write started'])
    finishWrite()
    await settle()
    assert.deepEqual(order, ['write started', 'write saved', 'asked first'])
  })

  it("mirrors a host turn's live command output to the terminal pane", async () => {
    const host = new FakeHost()
    const output: Array<[string, string | null]> = []
    const { link: line } = link(host, {
      onShellOutput: (chunk, taskId) => output.push([chunk, taskId]),
    })
    assert.ok(await line.ensureConnected())
    host.say({ t: 'shell-output', chunk: '1\n2\n', taskId: 'call-1' })
    assert.deepEqual(output, [['1\n2\n', 'call-1']])
  })

  it("saves a host turn's store write and tells the host the profile changed", async () => {
    const host = new FakeHost()
    const saved: unknown[] = []
    const { link: line } = link(host, {
      applyStoreWrite: (message) => {
        saved.push([message.store, message.changes])
      },
    })
    line.profileChanged()
    assert.equal(host.sent.length, 0, 'no host on the line yet')
    assert.ok(await line.ensureConnected())
    host.say({ t: 'store-write', store: 'config', changes: [{ key: 'k', deleted: true }] })
    line.profileChanged()
    assert.deepEqual(saved, [['config', [{ key: 'k', deleted: true }]]])
    assert.ok(host.sent.some((m) => m.t === 'profile-changed'))
  })

  it('keeps the host on the Guarded YOLO grants armed here, and takes only its activations', async () => {
    const host = new FakeHost()
    const guardedYolo = new GuardedYoloRegistry()
    const { link: line } = link(host, { guardedYolo })
    const phases = (): AppToHost[] => host.sent.filter((m) => m.t === 'guarded-yolo')
    // Armed before the line was up: sent once the host has attached.
    guardedYolo.arm('armed-early')
    assert.ok(await line.ensureConnected())
    assert.deepEqual(phases(), [{ t: 'guarded-yolo', threadId: 'armed-early', phase: 'armed' }])
    guardedYolo.arm('t1')
    guardedYolo.disable('armed-early')
    assert.deepEqual(phases().slice(1), [
      { t: 'guarded-yolo', threadId: 't1', phase: 'armed' },
      { t: 'guarded-yolo', threadId: 'armed-early', phase: 'off' },
    ])

    // A host turn activated the grant: the banner here says so.
    host.say({ t: 'guarded-yolo', threadId: 't1', phase: 'active' })
    assert.equal(guardedYolo.phase('t1'), 'active')
    // Nothing the host says arms a thread, or activates one never armed.
    host.say({ t: 'guarded-yolo', threadId: 'never-armed', phase: 'active' })
    host.say({ t: 'guarded-yolo', threadId: 'never-armed-2', phase: 'armed' })
    assert.deepEqual(guardedYolo.phases(), [{ threadId: 't1', phase: 'active' }])
  })

  it('tells the host it saved a write the host kept, so the host can forget it', async () => {
    const host = new FakeHost()
    const { link: line } = link(host, { applyStoreWrite: () => undefined })
    assert.ok(await line.ensureConnected())
    host.say({ t: 'store-write', store: 'config', changes: [{ key: 'k', value: 1 }], seq: 4 })
    await settle()
    assert.ok(host.sent.some((m) => m.t === 'store-write-saved' && m.seq === 4))
  })

  it('saves kept writes one after another, in order', async () => {
    const host = new FakeHost()
    const started: number[] = []
    let finishFirst: () => void = () => undefined
    const { link: line } = link(host, {
      applyStoreWrite: (message) => {
        started.push(message.seq ?? 0)
        if (message.seq === 1) return new Promise<void>((resolve) => (finishFirst = resolve))
        return undefined
      },
    })
    assert.ok(await line.ensureConnected())
    host.say({ t: 'store-write', store: 'settings', changes: [{ key: 'k', value: 1 }], seq: 1 })
    host.say({ t: 'store-write', store: 'settings', changes: [{ key: 'k', value: 2 }], seq: 2 })
    await settle()
    assert.deepEqual(started, [1], 'the second waits for the first')
    finishFirst()
    await settle()
    assert.deepEqual(started, [1, 2])
  })

  it('says nothing of a kept write that did not save, nor of any after it', async () => {
    const host = new FakeHost()
    let failNext = true
    let finishLast: () => void = () => undefined
    const { link: line } = link(host, {
      applyStoreWrite: (message) => {
        if (message.seq === 3) return new Promise<void>((resolve) => (finishLast = resolve))
        if (failNext) {
          failNext = false
          return Promise.reject(new Error('disk full'))
        }
        return undefined
      },
    })
    assert.ok(await line.ensureConnected())
    const kept = (seq: number): void => {
      host.say({ t: 'store-write', store: 'settings', changes: [{ key: 'k', value: seq }], seq })
    }
    kept(1)
    kept(2)
    kept(3)
    finishLast()
    await settle()
    assert.ok(
      !host.sent.some((m) => m.t === 'store-write-saved'),
      'the host keeps all three for the next app',
    )
  })
})

/** The host's background tasks (`desktop-shell-client.md`, step 2), as the app reads them. */
describe("TurnHostLink and the host's background tasks", () => {
  const running = {
    taskId: 'task-1',
    projectId: 'p1',
    threadId: 't1',
    handler: 'shell_process',
    provenance: 'agent',
    state: 'running',
    createdAt: 1,
    updatedAt: 1,
    trigger: { kind: 'immediate' },
    permissionSnapshot: {
      capturedAt: 1,
      autoRunSandboxCommands: true,
      projectSandboxEnabled: false,
    },
    reapproveOnWake: true,
    concurrencyClass: 'shell_process',
    attempt: 1,
    maxAttempts: 1,
  } as const

  it("hands the host's tasks on, and cancels one over the line", async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t === 'attach') reply({ t: 'tasks', tasks: [running] })
      if (message.t === 'task-op')
        reply({ t: 'task-op-answer', id: message.id, task: { ...running, state: 'cancelled' } })
    }
    const snapshots: string[][] = []
    const changes: string[] = []
    const lost: (number | null)[] = []
    const { link: line } = link(host, {
      onHostTasks: (tasks) => snapshots.push(tasks.map((task) => task.taskId)),
      onHostTask: (task) => changes.push(`${task.taskId} ${task.state}`),
      onHostTasksLost: (hostPid) => lost.push(hostPid),
    })
    assert.equal(await line.ensureConnected(), true)
    assert.deepEqual(snapshots, [['task-1']])
    host.say({ t: 'task', task: { ...running, state: 'completed' } })
    assert.deepEqual(changes, ['task-1 completed'])
    assert.equal((await line.taskOp('cancel', 'p1', 'task-1'))?.state, 'cancelled')
    const asked = host.sent.find((message) => message.t === 'task-op')
    assert.deepEqual(asked, {
      t: 'task-op',
      id: 'op-1',
      op: 'cancel',
      projectId: 'p1',
      taskId: 'task-1',
    })
    // A line that drops says so, with the host that was on it, and leaves
    // nothing the window could cancel.
    assert.deepEqual(lost, [])
    host.drop()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(lost, [4242])
    assert.deepEqual(snapshots, [['task-1']])
    assert.equal(await line.taskOp('cancel', 'p1', 'task-1'), null, 'no line')

    // Reaching the host again, without starting one, brings its tasks back.
    assert.equal(await line.reachTasks(), 'tasks')
    assert.deepEqual(snapshots, [['task-1'], ['task-1']])
    assert.equal((await line.taskOp('cancel', 'p1', 'task-1'))?.state, 'cancelled')
  })

  it('cancels through a retiring host of another version that sent its tasks', async () => {
    const host = new FakeHost()
    host.version = '0.0.1-older'
    host.answersAttach = false
    let sendsTasks = true
    host.respond = (message, reply): void => {
      if (message.t === 'attach') {
        if (sendsTasks) reply({ t: 'tasks', tasks: [running] })
        reply({ t: 'attached' })
      }
      if (message.t === 'task-op')
        reply({ t: 'task-op-answer', id: message.id, task: { ...running, state: 'cancelled' } })
    }
    const snapshots: string[][] = []
    const { link: line } = link(host, {
      onHostTasks: (tasks) => snapshots.push(tasks.map((task) => task.taskId)),
    })
    assert.equal(await line.ensureConnected(), false, 'it takes no turns')
    assert.equal(await line.reachTasks(), 'tasks')
    assert.deepEqual(snapshots, [['task-1']])
    assert.equal((await line.taskOp('cancel', 'p1', 'task-1'))?.state, 'cancelled')

    // One that never sent tasks is asked nothing it may not know.
    host.drop()
    await new Promise((resolve) => setImmediate(resolve))
    sendsTasks = false
    assert.equal(await line.reachTasks(), 'no-tasks')
    const asked = host.sent.filter((message) => message.t === 'task-op').length
    assert.equal(await line.taskOp('cancel', 'p1', 'task-1'), null)
    assert.equal(host.sent.filter((message) => message.t === 'task-op').length, asked)

    // Nothing listening at all: no host runs.
    host.drop()
    await new Promise((resolve) => setImmediate(resolve))
    host.reachable = false
    assert.equal(await line.reachTasks(), 'no-host')
    // A connect that failed otherwise, as on a full backlog, says nothing of a host.
    host.failure = 'error'
    assert.equal(await line.reachTasks(), 'no-tasks')
  })

  it('answers null for a task op with no host, or when the line drops first', async () => {
    const host = new FakeHost()
    const { link: line } = link(host)
    assert.equal(await line.taskOp('cancel', 'p1', 'task-1'), null, 'no host on the line')
    assert.equal(await line.ensureConnected(), true)
    const asked = line.taskOp('cancel', 'p1', 'task-1')
    host.drop()
    assert.equal(await asked, null)
  })
})

/**
 * A client-only app (`docs/plans/desktop-shell-client.md`, step 1) has no
 * `app` placement: every way a turn would come back to main is a refusal the
 * window shows, and nothing the host was sent is sent twice.
 */
describe('TurnHostLink in a client-only app', () => {
  const clientLink = (
    host: FakeHost,
    overrides: Partial<TurnHostLinkDependencies> = {},
  ): ReturnType<typeof link> => link(host, { clientOnly: true, ...overrides })

  /** The run is refused in the window, with words that match `reason`. */
  async function refused(placement: Promise<unknown>, reason: RegExp): Promise<void> {
    await assert.rejects(placement, (error: unknown) => {
      assert.ok(error instanceof TurnRefusedInWindow)
      assert.match(error.message, reason)
      assert.doesNotMatch(error.message, /harness|capabilit/i)
      return true
    })
  }

  /** Refused for what the window lacks: open it in the app. */
  const CANNOT =
    /^This chat can't run from this window yet.*Open it in the Copse app to continue\.$/

  /** Refused because it never started: send it again. */
  const SEND_AGAIN = /^This message didn't run: .*\. Send it again\.$/

  const acceptsAndEnds = (host: FakeHost): void => {
    host.respond = (message, reply): void => {
      if (message.t !== 'dispatch') return
      reply({ t: 'accepted', id: message.id, threadId: message.threadId })
      reply({ t: 'ended', id: message.id, threadId: message.threadId })
    }
  }

  it('runs a turn the host takes in the host', async () => {
    const host = new FakeHost()
    acceptsAndEnds(host)
    const { link: line } = clientLink(host)
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'host')
  })

  it('tells the host at every attach that it sends no prompt to another thread', async () => {
    const host = new FakeHost()
    acceptsAndEnds(host)
    const { link: line } = clientLink(host)
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'host')
    line
      .subscribe(
        't1',
        () => undefined,
        () => undefined,
      )
      ?.send({ t: 'attach' })
    const attaches = host.sent.filter((m) => m.t === 'attach')
    assert.equal(attaches.length, 2)
    for (const attach of attaches) assert.deepEqual(attach, { t: 'attach', threadPrompts: false })
    // An app that runs turns itself leaves the field out, as an older app does.
    const appHost = new FakeHost()
    acceptsAndEnds(appHost)
    const { link: appLine } = link(appHost)
    assert.equal(await appLine.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'host')
    assert.deepEqual(
      appHost.sent.filter((m) => m.t === 'attach'),
      [{ t: 'attach' }],
    )
  })

  it('waits for the launch to start the host rather than refusing a turn sent before', async () => {
    const host = new FakeHost()
    acceptsAndEnds(host)
    const booted = Promise.withResolvers<undefined>()
    let up = false
    let askedWhileBooting = 0
    const { link: line } = clientLink(host, {
      connect: (onMessage, onClose) => {
        if (!up) askedWhileBooting += 1
        return host.connect(onMessage, onClose)
      },
    })
    line.startingHost(booted.promise)
    const placed = line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN)
    await settle()
    up = true
    booted.resolve(undefined)
    assert.equal(await placed, 'host')
    assert.equal(askedWhileBooting, 0, 'the turn waited for the host to start')
    assert.equal(dispatched(host), 1)
  })

  it('starts a host that went away for the next turn rather than refusing it', async () => {
    const host = new FakeHost()
    acceptsAndEnds(host)
    const { link: line } = clientLink(host)
    let starts = 0
    line.restartHostWith(() => {
      starts += 1
      host.reachable = true
      return line.ensureConnected()
    })
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), 'host')
    assert.equal(starts, 0, 'a host that answers is not started again')
    host.reachable = false
    host.drop()
    assert.equal(line.ready, false)
    assert.equal(await line.run('p1', 't2', 'Again', reviewed('Again'), PLAIN), 'host')
    assert.equal(starts, 1)
    assert.equal(dispatched(host), 2)
  })

  it('starts a gone host once for turns sent together', async () => {
    const host = new FakeHost()
    acceptsAndEnds(host)
    host.reachable = false
    let ids = 0
    const { link: line } = clientLink(host, { createId: () => `op-${String((ids += 1))}` })
    let starts = 0
    line.restartHostWith(() => {
      starts += 1
      host.reachable = true
      return line.ensureConnected()
    })
    const placed = await Promise.all([
      line.run('p1', 't1', 'One', reviewed('One'), PLAIN),
      line.run('p1', 't2', 'Two', reviewed('Two'), PLAIN),
    ])
    assert.deepEqual(placed, ['host', 'host'])
    assert.equal(starts, 1)
  })

  it('refuses a turn when the host it starts again does not answer', async () => {
    const host = new FakeHost()
    host.reachable = false
    const { link: line } = clientLink(host)
    let starts = 0
    line.restartHostWith(() => {
      starts += 1
      return Promise.resolve(false)
    })
    await refused(line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), CANNOT)
    assert.equal(starts, 1)
  })

  it('refuses a turn the host refused', async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t === 'dispatch')
        reply({ t: 'refused', id: message.id, threadId: message.threadId, reason: 'no' })
    }
    const { link: line } = clientLink(host)
    await refused(line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), CANNOT)
    assert.equal(dispatched(host), 1)
    assert.deepEqual(line.runningThreadIds(), [])
  })

  it('says a thread another turn holds is busy, so the window queues the prompt', async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t === 'dispatch')
        reply({
          t: 'refused',
          id: message.id,
          threadId: message.threadId,
          reason: 'another process holds the thread',
          code: 'thread-busy',
        })
    }
    const { link: line } = clientLink(host)
    await assert.rejects(line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), (error) => {
      assert.ok(error instanceof AgentTurnBusyError)
      return true
    })
  })

  it('asks to send again a turn whose answer was lost and the host then says it refused', async () => {
    const host = new FakeHost()
    host.respond = (message, reply): void => {
      if (message.t === 'dispatch') {
        // The line drops before the host's answer arrives.
        queueMicrotask(() => {
          host.drop()
        })
      }
      if (message.t === 'status') reply({ t: 'status', id: message.id, state: 'refused' })
    }
    const { link: line } = clientLink(host)
    await refused(line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN), SEND_AGAIN)
    assert.equal(dispatched(host), 1, 'asked again, not sent again')
    assert.equal(host.connections, 2)
  })

  it('follows a turn whose answer was lost while the host still runs it', async () => {
    const host = new FakeHost()
    const asked = Promise.withResolvers<() => void>()
    host.respond = (message, reply): void => {
      if (message.t === 'dispatch') {
        queueMicrotask(() => {
          host.drop()
        })
      }
      if (message.t === 'status') {
        reply({ t: 'status', id: message.id, state: 'running' })
        asked.resolve(() => {
          reply({ t: 'ended', id: message.id, threadId: 't1' })
        })
      }
    }
    const followed = Promise.withResolvers<string>()
    const { link: line } = clientLink(host, {
      onThreadTaken: (_projectId, threadId) => {
        followed.resolve(threadId)
      },
    })
    const placed = line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN)
    const endTurn = await asked.promise
    assert.equal(await followed.promise, 't1')
    endTurn()
    assert.equal(await placed, 'host')
  })

  it('asks to send again a turn a dead host never claimed', async () => {
    const host = new FakeHost()
    host.respond = (message): void => {
      if (message.t !== 'dispatch') return
      queueMicrotask(() => {
        host.reachable = false
        host.drop()
      })
    }
    const { link: line } = clientLink(host, { isAlive: () => false })
    await refused(
      line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN),
      /background process that runs chats stopped before it started\. Send it again\.$/,
    )
  })

  it('refuses a turn when no host answers', async () => {
    const host = new FakeHost()
    host.reachable = false
    const { link: line } = clientLink(host)
    await refused(
      line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN),
      /background process that runs chats is not answering/,
    )
    assert.equal(dispatched(host), 0)
  })

  it('refuses a turn when the host is of another version', async () => {
    const host = new FakeHost()
    const { link: line } = clientLink(host, { version: '2.0.0' })
    await refused(
      line.run('p1', 't1', 'Hello', reviewed('Hello'), PLAIN),
      /from another version of Copse/,
    )
    assert.equal(dispatched(host), 0)
  })

  it('refuses a turn on a model the host cannot run, naming the model as the picker does', async () => {
    const host = new FakeHost()
    acceptsAndEnds(host)
    const { link: line } = clientLink(host)
    const chatgpt: TurnNeeds = { ...PLAIN, model: 'chatgpt-plan:gpt-5.5' }
    await refused(line.run('p1', 't1', 'Hello', reviewed('Hello'), chatgpt), CANNOT)
    await refused(
      line.run('p1', 't1', 'Hello', reviewed('Hello'), chatgpt),
      /its model, [^,]*ChatGPT plan, signs in with ChatGPT/,
    )
    await refused(
      line.run('p1', 't1', 'Hello', reviewed('Hello'), { ...PLAIN, pluginRuntimes: true }),
      /a plugin with its own tools is on/,
    )
    assert.equal(dispatched(host), 0)
  })

  it("refuses a turn that may use the agent's browser when the host has none", async () => {
    const host = new FakeHost()
    acceptsAndEnds(host)
    const browser: TurnNeeds = { ...PLAIN, browserTools: true }
    const { link: line } = clientLink(host)
    await refused(
      line.run('p1', 't1', 'Hello', reviewed('Hello'), browser),
      /the agent's browser is on/,
    )
    assert.equal(dispatched(host), 0)
    // A host that says it has the browser takes it.
    host.drop()
    host.capabilities = { ...NO_BROWSER_HOST, browserTools: true }
    assert.equal(await line.run('p1', 't1', 'Hello', reviewed('Hello'), browser), 'host')
    // The app that can run the turn itself sends it as before.
    const { link: app } = link(host)
    host.capabilities = NO_BROWSER_HOST
    assert.equal(await app.run('p1', 't2', 'Hello', reviewed('Hello'), browser), 'host')
  })

  it('refuses a thread with a model allowance rather than keeping it in the app', async () => {
    const host = new FakeHost()
    acceptsAndEnds(host)
    const threadId = randomUUID()
    await createAutomationBudget('turn-host-link-tests', threadId, 1)
    const { link: line } = clientLink(host)
    await refused(
      line.run('turn-host-link-tests', threadId, 'Hello', reviewed('Hello'), PLAIN),
      /it has a model allowance/,
    )
    assert.equal(dispatched(host), 0)
  })
})

const NO_BROWSER_HOST: WorkerCapabilities = {
  roles: ['turns'],
  models: { chatgptPlan: false, externalAgents: false, remoteAgents: false },
  pluginRuntimes: false,
  sandbox: true,
  browserTools: false,
}

/** Lets the link's saves and acknowledgements run to the end. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve))
}
