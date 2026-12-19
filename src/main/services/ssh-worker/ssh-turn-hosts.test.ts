import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SshExecResult } from '@shared/types/ssh-workspace.ts'
import type { SshConnection } from '../ssh-workspace/connection-manager.ts'
import { FakeSshTransport } from '../ssh-workspace/fake-ssh-transport.ts'
import type { TurnPlacement } from '../turn-host/turn-host-link.ts'
import type { HostKeyLease, HostInferRequest } from '../turn-host/turn-host-protocol.ts'
import { TURN_TOKEN_BUDGET } from '../turn-host/turn-token-budget.ts'
import type { HostAgentChoice } from './ssh-host-agent.ts'
import { NO_CAPABILITIES, type WorkerCapabilities } from '../worker-protocol/worker-capabilities.ts'

const TURNS: WorkerCapabilities = { ...NO_CAPABILITIES, roles: ['turns'] }
import { setSetting } from '../storage/settings.ts'
import { getThreadMeta, saveProjectThread } from '../thread-store.ts'
import { readSshHostTurnNote, type SshHostTurnNote } from './ssh-host-turn-note.ts'
import {
  SshTurnHosts,
  hostMayReleaseAgent,
  noteHostTurn,
  observeSshHostLetGo,
  sshHostAgentFor,
  tellLetGo,
  sshProjectOf,
  type SshTurnHostDependencies,
  type SshTurnHostLink,
} from './ssh-turn-hosts.ts'
import type { ReviewedTurn } from '../turn-host/reviewed-turn.ts'

/** What main's protected review decided, for a prompt with no history or plan. */
const reviewed = (content: string): ReviewedTurn => ({ content, history: [], plan: null })

const NODE = { version: '24.1.0', execPath: '/usr/bin/node', home: '/home/me' }
const PROJECT = { id: 'p1', name: 'Site', path: '/srv/site' }
const NEEDS = { model: 'm', pluginRuntimes: false, sandbox: false, browserTools: false }

/** The time the hosts see, which a test moves on. */
const clock = { now: 1_000 }

function call(
  threadId: string,
  model: string,
  text = 'hi',
  maxOutputTokens?: number,
): HostInferRequest {
  return {
    t: 'infer',
    id: 'c1',
    threadId,
    model,
    providerOptions: maxOutputTokens === undefined ? {} : { maxOutputTokens },
    messages: [{ role: 'user', content: text }],
    tools: [],
  }
}

/** A host whose commands all succeed; what ran, by what it was for. */
function connection(
  failSeed = false,
  held: () => boolean = () => false,
): { connection: SshConnection; ran: string[] } {
  const ran: string[] = []
  return {
    ran,
    connection: {
      host: { id: 'dev', label: 'Dev Server', host: 'dev.example' },
      transport: new FakeSshTransport(),
      execArgv: (argv): Promise<SshExecResult> => {
        const script = argv[2] ?? ''
        const kind = script.includes('renameSync(part, file)')
          ? 'stores'
          : script.includes("process.stdout.write(text + '")
            ? 'mirror'
            : script.includes('prefixHash')
              ? 'state'
              : (argv[0] ?? '')
        ran.push(kind)
        return Promise.resolve({
          stdout:
            kind === 'state'
              ? `${JSON.stringify({ size: -1, prefixHash: '', held: held() })}\n`
              : '',
          stderr: failSeed && kind === 'stores' ? 'disk full' : '',
          code: failSeed && kind === 'stores' ? 1 : 0,
        })
      },
      execShell: () => Promise.reject(new Error('not used')),
    },
  }
}

function hosts(
  conn: SshConnection,
  placement: TurnPlacement | Promise<TurnPlacement>,
  started: boolean | 'throws' = true,
  onRun?: () => void,
  settings: Promise<Record<string, unknown>> = Promise.resolve({
    model: 'm',
    smallTasksModel: 'small',
  }),
  capabilities: WorkerCapabilities = TURNS,
): { hosts: SshTurnHosts; events: string[]; deps: SshTurnHostDependencies } {
  const events: string[] = []
  const link: SshTurnHostLink = {
    stop: (threadId): boolean => {
      events.push(`stop ${threadId}`)
      return true
    },
    stopAllForQuit: (): Promise<void> => {
      events.push('stop-all')
      return Promise.resolve()
    },
    ensureConnected: (): Promise<boolean> => Promise.resolve(true),
    ready: true,
    profileChanged: (): void => {
      events.push('profile-changed')
    },
    run: async (
      _projectId,
      _threadId,
      _payload,
      _reviewed,
      _needs,
      keys,
    ): Promise<TurnPlacement> => {
      events.push('run')
      if (keys !== undefined) events.push(`keys ${JSON.stringify(keys)}`)
      onRun?.()
      return placement
    },
    close: (): void => {
      events.push('close')
    },
    subscribe: (): null => null,
    releaseAgent: (threadId): Promise<boolean> => {
      events.push(`release ${threadId}`)
      return Promise.resolve(true)
    },
  }
  const deps: SshTurnHostDependencies = {
    start: () =>
      started === 'throws'
        ? Promise.reject(new Error('the line dropped'))
        : Promise.resolve(
            started
              ? {
                  ok: true,
                  localSocket: '/l.sock',
                  remoteSocket: '/r.sock',
                  uploaded: false,
                  hello: { version: '1', pid: 1, capabilities },
                  node: NODE,
                }
              : { ok: false, reason: 'the user kept turns on this computer' },
          ),
    connection: () => conn,
    settings: () => settings,
    link: () => link,
    follow: () => {
      events.push('follow')
      return () => events.push('unfollow')
    },
    settleRunning: (_projectId, threadId) => {
      events.push(`settle ${threadId}`)
      return Promise.resolve()
    },
    settleStopped: (_projectId, threadId) => {
      events.push(`settle stopped ${threadId}`)
      return Promise.resolve()
    },
    wait: () => Promise.resolve(),
    now: () => clock.now,
    log: () => undefined,
  }
  return { hosts: new SshTurnHosts(deps), events, deps }
}

describe("an SSH thread's turns on its host", () => {
  it('gives the worker the thread, follows the turn and copies it back', async () => {
    const { connection: conn, ran } = connection()
    const { hosts: turnHosts, events } = hosts(conn, 'host')
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'host')
    assert.deepEqual(events, ['profile-changed', 'follow', 'run', 'settle t1', 'unfollow'])
    // Stores, what the host has of the thread, whether the turn still holds
    // it there, then what the copy back finds there (here: nothing ahead).
    assert.deepEqual(ran, ['stores', 'state', 'state', 'state'])
  })

  it('connects to a host nothing has connected yet before reaching it for a hand-off', async () => {
    const { connection: conn } = connection()
    const { deps } = hosts(conn, 'host')
    let connected = false
    const asked: string[] = []
    const reaching = new SshTurnHosts({
      ...deps,
      connection: (): SshConnection | null => (connected ? conn : null),
      connect: (hostId): Promise<void> => {
        asked.push(hostId)
        connected = true
        return Promise.resolve()
      },
    })
    const reached = await reaching.reach('dev')
    assert.deepEqual(asked, ['dev'])
    assert.equal(reached?.connection, conn)
    assert.equal(await reaching.reach('dev').then((again) => again?.connection), conn)
    assert.deepEqual(asked, ['dev'], 'a connected host is not connected again')

    const failing = new SshTurnHosts({
      ...deps,
      connection: (): null => null,
      connect: (): Promise<never> => Promise.reject(new Error('no route to host')),
    })
    assert.equal(await failing.reach('dev'), null)
  })

  it('leases the turn the keys the user gave its host, for its models and time limit', async () => {
    const { deps, events } = hosts(connection().connection, 'host')
    const asked: string[] = []
    const logs: string[] = []
    const turnHosts = new SshTurnHosts({
      ...deps,
      log: (line): void => {
        logs.push(line)
      },
      keys: (hostId, models, expiresAt): Promise<HostKeyLease> => {
        asked.push(`${hostId} ${models.join(',')} ${String(expiresAt - clock.now)}`)
        return Promise.resolve({
          expiresAt,
          routes: [
            {
              model: 'm',
              description: { kind: 'anthropic', model: 'm', apiKeySlug: 'anthropic', params: {} },
              apiKey: 'sk-host',
            },
          ],
        })
      },
    })
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed('Hi'), NEEDS), 'host')
    assert.deepEqual(asked, [`dev m,small ${String(4 * 60 * 60_000)}`])
    // The turn takes the routes, and the app's log names the provider, never the key.
    const sent = events.find((event) => event.startsWith('keys '))
    assert.match(sent ?? '', /"model":"m".*"apiKey":"sk-host"/)
    assert.ok(logs.some((line) => line.includes("t1 took its host's anthropic key to dev")))
    assert.ok(!logs.some((line) => line.includes('sk-host')))

    // Keys that cannot be read leave the turn to relay its calls.
    const failing = new SshTurnHosts({
      ...deps,
      keys: (): Promise<HostKeyLease> => Promise.reject(new Error('locked')),
    })
    assert.equal(await failing.run('dev', PROJECT, 't2', '{}', reviewed('Hi'), NEEDS), 'host')
  })

  it('refuses a prompt for a thread still running there, and stops it there', async () => {
    const ended = Promise.withResolvers<TurnPlacement>()
    const running = Promise.withResolvers<undefined>()
    const { hosts: turnHosts, events } = hosts(connection().connection, ended.promise, true, () => {
      running.resolve(undefined)
    })
    const first = turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS)
    await assert.rejects(
      turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS),
      /still running/,
    )
    await running.promise
    assert.deepEqual(turnHosts.runningThreadIds(), ['t1'])
    assert.equal(turnHosts.stop('t1'), true)
    assert.equal(turnHosts.stop('t2'), false)
    assert.ok(events.includes('stop t1'))
    assert.ok(turnHosts.admits('dev', 't1') && turnHosts.admits('dev', 't1', 'p1'))
    assert.ok(!turnHosts.admits('dev', 't2') && !turnHosts.admits('other', 't1'))
    assert.ok(!turnHosts.admits('dev', 't1', 'p2'))
    // The turn's model, and a role model from the settings, are called for it.
    assert.equal(turnHosts.refuseCall('dev', call('t1', 'm')), null)
    assert.equal(turnHosts.refuseCall('dev', call('t1', 'small')), null)
    assert.match(turnHosts.refuseCall('dev', call('t1', 'other-model')) ?? '', /does not use/)
    assert.match(turnHosts.refuseCall('dev', call('t2', 'm')) ?? '', /no turn/)
    assert.match(turnHosts.refuseCall('other', call('t1', 'm')) ?? '', /no turn/)
    assert.match(
      turnHosts.refuseCall('dev', call('t1', 'm', 'x'.repeat(200_000_000))) ?? '',
      /token budget/,
    )
    // What a call may get back counts too.
    assert.match(
      turnHosts.refuseCall('dev', call('t1', 'm', 'hi', 39_900_000)) ?? '',
      /token budget/,
    )
    clock.now += 5 * 60 * 60_000
    assert.match(turnHosts.refuseCall('dev', call('t1', 'm')) ?? '', /time limit/)
    ended.resolve('host')
    assert.equal(await first, 'host')
    assert.deepEqual(turnHosts.runningThreadIds(), [])
  })

  it('copies nothing back for a turn the app runs', async () => {
    const { connection: conn, ran } = connection()
    const { hosts: turnHosts } = hosts(conn, 'app')
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'app')
    assert.ok(!ran.includes('mirror'))
  })

  it('runs the turn in the app when the worker cannot start or be given the thread', async () => {
    const declined = hosts(connection().connection, 'host', false)
    assert.equal(await declined.hosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'app')
    assert.deepEqual(declined.events, [])

    // A start that fails outright runs the turn here too, and is tried again.
    const failed = hosts(connection().connection, 'host', 'throws')
    assert.equal(await failed.hosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'app')
    assert.equal(await failed.hosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'app')
    await failed.hosts.stopAllForQuit(10)

    const full = hosts(connection(true).connection, 'host')
    assert.equal(await full.hosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'app')
    assert.ok(!full.events.includes('run'))

    // A worker that says it runs no turns is given nothing of the thread.
    const { connection: conn, ran } = connection()
    const unable = hosts(conn, 'host', true, undefined, undefined, NO_CAPABILITIES)
    assert.equal(await unable.hosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'app')
    assert.deepEqual(ran, [])
    assert.ok(!unable.events.includes('run'))
  })

  it("runs a coding agent's turn there only with what the agent may take there", async () => {
    const AGENT_NEEDS = { ...NEEDS, model: 'acp:claude' }
    const { connection: conn, ran } = connection()
    const agents = { ...TURNS, models: { ...TURNS.models, externalAgents: true } }
    const {
      hosts: turnHosts,
      events,
      deps,
    } = hosts(conn, 'host', true, undefined, undefined, agents)
    deps.hostAgent = (): HostAgentChoice => ({
      cannot: 'coding agents on the remote machine are off',
    })
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), AGENT_NEEDS), 'app')
    assert.ok(!events.includes('run'))
    assert.deepEqual(ran, [])
    deps.hostAgent = (): HostAgentChoice => ({
      agent: { id: 'claude', title: 'Claude', command: 'c', enabled: true },
    })
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), AGENT_NEEDS), 'host')
    assert.ok(events.includes('run'))
  })

  it("refuses, with why, a moved thread's turn the worker cannot run there", async () => {
    const { connection: conn, ran } = connection()
    const { hosts: turnHosts, events, deps } = hosts(conn, 'host')
    const placed = { placed: true }
    await assert.rejects(
      turnHosts.run(
        'dev',
        PROJECT,
        't1',
        '{}',
        reviewed(''),
        { ...NEEDS, model: 'chatgpt-plan:acct#gpt' },
        placed,
      ),
      /cannot run on its Copse machine now, because its model signs in with ChatGPT.*bring the thread back/,
    )
    await assert.rejects(
      turnHosts.run(
        'dev',
        PROJECT,
        't1',
        '{}',
        reviewed(''),
        { ...NEEDS, pluginRuntimes: true },
        placed,
      ),
      /cannot run on its Copse machine now, because a plugin/,
    )
    deps.hostAgent = (): HostAgentChoice => ({
      cannot: 'coding agents on the remote machine are off',
    })
    await assert.rejects(
      turnHosts.run(
        'dev',
        PROJECT,
        't1',
        '{}',
        reviewed(''),
        { ...NEEDS, model: 'acp:claude' },
        placed,
      ),
      /cannot run on its Copse machine now/,
    )
    assert.deepEqual(ran, [])
    assert.ok(!events.includes('run'))
    // A refused turn holds nothing: the next one the worker can run goes there.
    delete deps.hostAgent
    assert.equal(
      await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS, placed),
      'host',
    )
  })

  it('says, before a thread moves there, why its turns could not run on the worker', async () => {
    const { hosts: turnHosts, deps } = hosts(connection().connection, 'host')
    assert.equal(await turnHosts.turnCannotRun('dev', NEEDS), null)
    assert.match(
      (await turnHosts.turnCannotRun('dev', { ...NEEDS, model: 'chatgpt-plan:acct#gpt' })) ?? '',
      /ChatGPT/,
    )
    assert.match(
      (await turnHosts.turnCannotRun('dev', { ...NEEDS, pluginRuntimes: true })) ?? '',
      /plugin/,
    )
    deps.hostAgent = (): HostAgentChoice => ({
      cannot: 'coding agents on the remote machine are off',
    })
    assert.match(
      (await turnHosts.turnCannotRun('dev', { ...NEEDS, model: 'acp:claude' })) ?? '',
      /coding agents on the remote machine are off|external coding agent/,
    )
    const unable = hosts(connection().connection, 'host', false)
    assert.notEqual(await unable.hosts.turnCannotRun('dev', NEEDS), null)
  })

  it("stops an agent's own turn on each worker this app opened", async () => {
    const { hosts: turnHosts, events } = hosts(connection().connection, 'host')
    turnHosts.stopAgent('t1')
    assert.ok(!events.includes('stop t1'), 'no worker opened yet')
    assert.equal(await turnHosts.run('dev', PROJECT, 't2', '{}', reviewed(''), NEEDS), 'host')
    turnHosts.stopAgent('t1')
    assert.ok(events.includes('stop t1'))
  })

  it("has a host's worker let a thread's agent go, and asks no host it never started", async () => {
    const { hosts: turnHosts, events } = hosts(connection().connection, 'host')
    assert.equal(await turnHosts.releaseAgent('dev', 't1'), true)
    assert.ok(!events.includes('release t1'))
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'host')
    assert.equal(await turnHosts.releaseAgent('dev', 't1'), true)
    assert.ok(events.includes('release t1'))
  })

  it('runs nothing on the host for a turn stopped while it was given the thread', async () => {
    const { connection: conn } = connection()
    const gate = Promise.withResolvers<Record<string, unknown>>()
    const { hosts: turnHosts, events } = hosts(conn, 'host', true, undefined, gate.promise)
    const run = turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS)
    assert.equal(turnHosts.stop('t1'), true)
    gate.resolve({})
    assert.equal(await run, 'host')
    assert.ok(!events.includes('run'))
    assert.ok(events.includes('settle t1'))
  })

  it('runs nothing on the host for a turn stopped while its keys were read', async () => {
    const { deps, events } = hosts(connection().connection, 'host')
    const reading = Promise.withResolvers<undefined>()
    const gate = Promise.withResolvers<HostKeyLease | undefined>()
    const turnHosts = new SshTurnHosts({
      ...deps,
      keys: (): Promise<HostKeyLease | undefined> => {
        reading.resolve(undefined)
        return gate.promise
      },
    })
    const run = turnHosts.run('dev', PROJECT, 't1', '{}', reviewed('Hi'), NEEDS)
    await reading.promise
    assert.equal(turnHosts.stop('t1'), true)
    gate.resolve(undefined)
    assert.equal(await run, 'host')
    assert.ok(!events.includes('run'))
    assert.ok(events.includes('settle t1'))
  })

  it('keeps a turn the host still holds running here, and stops it there', async () => {
    // From the turn on, the host holds the thread and cannot be read, until
    // the app stops looking (twenty failed reads in a row).
    const looks = { held: false, unreadable: false }
    const base = connection(false, () => looks.held)
    const conn: SshConnection = {
      ...base.connection,
      execArgv: (argv, options) =>
        looks.unreadable && (argv[2] ?? '').includes('prefixHash')
          ? Promise.resolve({ code: 1, stdout: '', stderr: 'gone' })
          : base.connection.execArgv(argv, options),
    }
    const { hosts: turnHosts, events } = hosts(conn, 'host', true, () => {
      looks.held = true
      looks.unreadable = true
    })
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'host')
    assert.deepEqual(turnHosts.runningThreadIds(), ['t1'])
    assert.ok(!events.includes('settle t1'))
    await assert.rejects(
      turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS),
      /still running/,
    )

    // The host is back: Stop reaches it, and once it lets go the thread comes back.
    looks.unreadable = false
    looks.held = false
    assert.equal(turnHosts.stop('t1'), true)
    while (turnHosts.runningThreadIds().length > 0)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.ok(events.includes('stop t1'))
    // Settled as stopped, not cut off, so nothing continues it.
    assert.equal(events.at(-1), 'settle stopped t1')

    await turnHosts.stopAllForQuit(10)
    assert.equal(events.at(-1), 'stop-all')
  })

  it('keeps a note of a turn given to a host until its copy back', async () => {
    const { hosts: turnHosts, events, deps } = hosts(connection().connection, 'host')
    deps.notes = {
      write: (_projectId, threadId, note): Promise<void> => {
        events.push(`note ${threadId} ${JSON.stringify(note)}`)
        return Promise.resolve()
      },
      clear: (_projectId, threadId): Promise<void> => {
        events.push(`clear ${threadId}`)
        return Promise.resolve()
      },
    }
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'host')
    assert.deepEqual(events, [
      'profile-changed',
      `note t1 ${JSON.stringify({ hostId: 'dev', startedAt: clock.now, models: ['m', 'small'] })}`,
      'follow',
      'run',
      'settle t1',
      'clear t1',
      'unfollow',
    ])

    // A turn the worker turned down runs here: no note is left of it.
    const app = hosts(connection().connection, 'app')
    const cleared: string[] = []
    app.deps.notes = {
      write: (): Promise<void> => Promise.resolve(),
      clear: (_projectId, threadId): Promise<void> => {
        cleared.push(threadId)
        return Promise.resolve()
      },
    }
    assert.equal(await app.hosts.run('dev', PROJECT, 't2', '{}', reviewed(''), NEEDS), 'app')
    assert.deepEqual(cleared, ['t2'])
  })

  it('follows, after a relaunch, a turn its note says a host still runs', async () => {
    const looks = { held: true }
    const {
      hosts: turnHosts,
      events,
      deps,
    } = hosts(connection(false, () => looks.held).connection, 'host')
    const cleared: string[] = []
    deps.notes = {
      write: (): Promise<void> => Promise.resolve(),
      clear: (_projectId, threadId): Promise<void> => {
        cleared.push(threadId)
        return Promise.resolve()
      },
    }
    deps.repaint = (_projectId, threadId): Promise<void> => {
      events.push(`repaint ${threadId}`)
      return Promise.resolve()
    }
    // Told once the thread is free here, so a turn the host was cut off in is continued.
    deps.letGo = (_projectId, threadId): void => {
      events.push(`let go ${threadId}`)
    }
    // Waiting for the host: running as far as the window knows, but nothing
    // the host asks for this thread is answered yet.
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now,
      models: ['m'],
    })
    assert.deepEqual(turnHosts.runningThreadIds(), ['t1'])
    assert.equal(turnHosts.admits('dev', 't1'), false)
    const refused: string[] = []
    deps.refused = (_projectId, threadId): Promise<void> => {
      refused.push(threadId)
      return Promise.resolve()
    }
    await assert.rejects(
      turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS),
      /still running/,
    )
    // Kept as refused, so the copy back puts it after the host's turn.
    assert.deepEqual(refused, ['t1'])

    // The host is reached: the turn is followed, and its calls answered for
    // the models it was given, and no other.
    const waits: Array<() => void> = []
    deps.wait = (): Promise<void> =>
      new Promise<void>((resolve) => {
        waits.push(resolve)
      })
    turnHosts.resumeWaiting('dev')
    while (waits.length === 0)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.ok(events.includes('follow'))
    assert.equal(turnHosts.admits('dev', 't1', PROJECT.id), true)
    assert.equal(turnHosts.refuseCall('dev', call('t1', 'm')), null)
    assert.match(turnHosts.refuseCall('dev', call('t1', 'other')) ?? '', /does not use other/)

    // Once the host lets go, the thread comes back and the note goes.
    looks.held = false
    waits.shift()?.()
    while (turnHosts.runningThreadIds().length > 0)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.deepEqual(events.slice(-4), ['settle t1', 'repaint t1', 'unfollow', 'let go t1'])
    assert.deepEqual(cleared, ['t1'])
    assert.equal(turnHosts.admits('dev', 't1'), false)
  })

  it('gives a followed turn the host let go of one continuation, decided by its note here', async () => {
    /** Follow a noted turn to its end; what the app was told and noted. */
    const follow = async (
      note: { startedAt: number; spent?: number; continues?: true },
      options: { stop?: boolean; copyFails?: boolean } = {},
    ): Promise<{ events: string[]; letGo: unknown[] }> => {
      const base = connection()
      let looks = 0
      const conn: SshConnection = {
        ...base.connection,
        // With the copy back failing, the line drops after the look that
        // found the thread let go of.
        execArgv: (argv, opts) =>
          options.copyFails === true && (argv[2] ?? '').includes('prefixHash') && (looks += 1) > 1
            ? Promise.reject(new Error('Connection reset'))
            : base.connection.execArgv(argv, opts),
      }
      const { hosts: turnHosts, events, deps } = hosts(conn, 'host', options.stop ? false : true)
      const letGo: unknown[] = []
      deps.letGo = (_projectId, threadId, grant): void => {
        letGo.push({ threadId, ...grant })
      }
      turnHosts.awaitHost('dev', PROJECT, 't1', { hostId: 'dev', models: ['m'], ...note })
      if (options.stop === true) {
        // Stopped while the machine is out of reach, then it is back.
        assert.equal(turnHosts.stop('t1'), true)
        for (let i = 0; i < 20; i++)
          await new Promise<void>((resolve) => {
            queueMicrotask(resolve)
          })
        deps.start = hosts(conn, 'host').deps.start
      }
      turnHosts.resumeWaiting('dev')
      for (let i = 0; i < 1_000 && turnHosts.runningThreadIds().length > 0; i++)
        await new Promise<void>((resolve) => {
          queueMicrotask(resolve)
        })
      assert.deepEqual(turnHosts.runningThreadIds(), [])
      return { events, letGo }
    }

    // Cut off on the machine: one continuation, from where the turn was.
    const cutOff = await follow({ startedAt: clock.now - 5, spent: 700 })
    assert.deepEqual(cutOff.letGo, [{ threadId: 't1', startedAt: clock.now - 5, spent: 700 }])
    // A continuation cut off in turn, or a turn past its time limit: none.
    assert.deepEqual((await follow({ startedAt: clock.now, continues: true })).letGo, [])
    assert.deepEqual((await follow({ startedAt: clock.now - 5 * 60 * 60_000 })).letGo, [])
    // The user pressed Stop while the machine was out of reach: settled as
    // stopped once it is back, and not continued.
    const stopped = await follow({ startedAt: clock.now }, { stop: true })
    assert.deepEqual(stopped.letGo, [])
    assert.ok(stopped.events.includes('settle stopped t1'))
    // The copy back failed: the copy here is stale, so nothing continues from it.
    assert.deepEqual((await follow({ startedAt: clock.now }, { copyFails: true })).letGo, [])
  })

  it('has the launch pass leave a thread a follow brought back, continued or not', async () => {
    const { hosts: turnHosts, deps } = hosts(connection().connection, 'host')
    const letGo: string[] = []
    deps.letGo = (_projectId, threadId): void => {
      letGo.push(threadId)
    }
    // Past its four hours: no continuation, but its copy is back and settled.
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      models: ['m'],
      startedAt: clock.now - 5 * 60 * 60_000,
    })
    turnHosts.resumeWaiting('dev')
    for (let i = 0; i < 1_000 && turnHosts.runningThreadIds().length > 0; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.deepEqual(letGo, [])
    assert.equal(turnHosts.followedBack('t1'), true)
    assert.equal(turnHosts.followedBack('t2'), false)
  })

  it('keeps a Stop made while the host is out of reach across a relaunch', async () => {
    const written: SshHostTurnNote[] = []
    const out = hosts(connection().connection, 'host', false)
    out.deps.notes = {
      write: (_projectId, _threadId, note): Promise<void> => {
        written.push(note)
        return Promise.resolve()
      },
      clear: (): Promise<void> => Promise.resolve(),
    }
    out.hosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      models: ['m'],
      startedAt: clock.now,
    })
    assert.equal(out.hosts.stop('t1'), true)
    for (let i = 0; i < 20 && written.length === 0; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    const note = written.at(-1)
    assert.ok(note)
    assert.equal(note.stopped, true)

    // The next launch: the machine is back, and the Stop reaches it first.
    const next = hosts(connection().connection, 'host')
    const letGo: string[] = []
    next.deps.letGo = (_projectId, threadId): void => {
      letGo.push(threadId)
    }
    next.hosts.awaitHost('dev', PROJECT, 't1', note)
    next.hosts.resumeWaiting('dev')
    for (let i = 0; i < 1_000 && next.hosts.runningThreadIds().length > 0; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.ok(next.events.includes('stop t1'))
    assert.ok(next.events.includes('settle stopped t1'))
    assert.deepEqual(letGo, [])
  })

  it('runs a continuation within the budget its cut-off turn left, and notes it as one', async () => {
    const { hosts: turnHosts, events, deps } = hosts(connection().connection, 'host')
    deps.notes = {
      write: (_projectId, threadId, note): Promise<void> => {
        events.push(`note ${threadId} ${JSON.stringify(note)}`)
        return Promise.resolve()
      },
      clear: (): Promise<void> => Promise.resolve(),
    }
    const frozen: string[] = []
    const placement = await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed('Continue'), NEEDS, {
      continuation: { startedAt: clock.now - 5, spent: TURN_TOKEN_BUDGET },
      freezeAfterSeed: () => {
        frozen.push('after seed')
        return Promise.resolve({ history: [], plan: null })
      },
    })
    assert.equal(placement, 'host')
    assert.deepEqual(frozen, ['after seed'])
    assert.ok(
      events.includes(
        `note t1 ${JSON.stringify({ hostId: 'dev', startedAt: clock.now - 5, models: ['m', 'small'], spent: TURN_TOKEN_BUDGET, continues: true })}`,
      ),
    )
  })

  it('keeps a let-go told before anyone observes it for the observer to come', () => {
    const grant = { startedAt: 1, spent: 2 }
    observeSshHostLetGo(null)
    tellLetGo('p1', 't1', grant)
    const told: unknown[] = []
    observeSshHostLetGo((projectId, threadId, given) => told.push([projectId, threadId, given]))
    tellLetGo('p1', 't2', grant)
    observeSshHostLetGo(null)
    assert.deepEqual(told, [
      ['p1', 't1', grant],
      ['p1', 't2', grant],
    ])
  })

  it('runs a prompt sent once the window saw a followed turn end, not waiting for the next look', async () => {
    const looks = { held: true }
    const { connection: conn } = connection(false, () => looks.held)
    const { hosts: turnHosts, deps } = hosts(conn, 'host')
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now,
      models: ['m'],
    })
    // The next look is a long way off.
    let looked = 0
    deps.wait = (): Promise<void> => {
      looked++
      return new Promise<void>(() => undefined)
    }
    turnHosts.resumeWaiting('dev')
    while (looked === 0)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    // The host let go: the prompt has the app look now, and runs.
    looks.held = false
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'host')
  })

  it('reaches the host with a Stop made while it was being reached after a relaunch', async () => {
    const { hosts: turnHosts, events, deps } = hosts(connection().connection, 'host')
    const started = deps.start
    // The worker starts only once the test lets it.
    const asked = Promise.withResolvers<() => void>()
    deps.start = (hostId): ReturnType<typeof started> =>
      new Promise((resolve) => {
        asked.resolve(() => {
          resolve(started(hostId))
        })
      })
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now,
      models: ['m'],
    })
    turnHosts.resumeWaiting('dev')
    const reach = await asked.promise
    assert.equal(turnHosts.stop('t1'), true)
    reach()
    while (turnHosts.runningThreadIds().length > 0)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.ok(
      events.indexOf('stop t1') >= 0 && events.indexOf('stop t1') < events.indexOf('follow'),
    )
  })

  it('drops the notes of the turns a quit stopped, so the next launch continues them', async () => {
    // The turn is under way on the host once the link runs it.
    const running = Promise.withResolvers<undefined>()
    const { hosts: turnHosts, deps } = hosts(
      connection().connection,
      new Promise<TurnPlacement>(() => undefined),
      true,
      () => {
        running.resolve(undefined)
      },
    )
    const cleared: string[] = []
    deps.notes = {
      write: (): Promise<void> => Promise.resolve(),
      clear: (_projectId, threadId): Promise<void> => {
        cleared.push(threadId)
        return Promise.resolve()
      },
    }
    void turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS)
    await running.promise
    await turnHosts.stopAllForQuit(10)
    assert.deepEqual(cleared, ['t1'])
  })

  it('follows a turn again when its host comes back after the line was lost', async () => {
    // The host cannot be read until the app stops looking (twenty reads).
    const looks = { unreadable: true }
    const base = connection(false, () => true)
    const conn: SshConnection = {
      ...base.connection,
      execArgv: (argv, options) =>
        looks.unreadable && (argv[2] ?? '').includes('prefixHash')
          ? Promise.resolve({ code: 1, stdout: '', stderr: 'gone' })
          : base.connection.execArgv(argv, options),
    }
    const { hosts: turnHosts, events } = hosts(conn, 'host')
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now,
      models: ['m'],
    })
    turnHosts.resumeWaiting('dev')
    while (!events.includes('unfollow'))
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.deepEqual(turnHosts.runningThreadIds(), ['t1'])
    assert.equal(turnHosts.admits('dev', 't1'), false)

    // Back: followed again.
    turnHosts.resumeWaiting('dev')
    for (let i = 0; i < 1_000 && events.filter((event) => event === 'follow').length < 2; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.equal(events.filter((event) => event === 'follow').length, 2)
    assert.equal(turnHosts.admits('dev', 't1'), true)
  })

  it('keeps a noted turn waiting while its host cannot be reached', async () => {
    const { hosts: turnHosts, events } = hosts(connection().connection, 'host', false)
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now,
      models: ['m'],
    })
    turnHosts.resumeWaiting('elsewhere')
    turnHosts.resumeWaiting('dev')
    // The failed start, then back to waiting for the next connection.
    for (let i = 0; i < 20; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.deepEqual(turnHosts.runningThreadIds(), ['t1'])
    assert.equal(turnHosts.admits('dev', 't1'), false)
    assert.ok(!events.includes('follow'))
  })

  it('follows a first run whose line was lost within what the turn was given', async () => {
    // The host holds the thread from the turn on, and cannot be read until
    // the app stops looking (twenty reads).
    const looks = { held: false, unreadable: false }
    const base = connection(false, () => looks.held)
    const conn: SshConnection = {
      ...base.connection,
      execArgv: (argv, options) =>
        looks.unreadable && (argv[2] ?? '').includes('prefixHash')
          ? Promise.resolve({ code: 1, stdout: '', stderr: 'gone' })
          : base.connection.execArgv(argv, options),
    }
    const spent: { turnHosts?: SshTurnHosts; refused?: string | null | undefined } = {}
    const {
      hosts: turnHosts,
      events,
      deps,
    } = hosts(conn, 'host', true, () => {
      // Most of the turn's budget goes on its first call.
      spent.refused = spent.turnHosts?.refuseCall('dev', call('t1', 'm', 'hi', 39_000_000))
      looks.held = true
      looks.unreadable = true
    })
    spent.turnHosts = turnHosts
    const startedAt = clock.now
    assert.equal(await turnHosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'host')
    assert.equal(spent.refused, null)
    assert.deepEqual(turnHosts.runningThreadIds(), ['t1'])
    assert.equal(turnHosts.admits('dev', 't1'), false)

    // Back: followed again, with what the turn already spent, its models and its start.
    looks.unreadable = false
    const waits: Array<() => void> = []
    deps.wait = (): Promise<void> =>
      new Promise<void>((resolve) => {
        waits.push(resolve)
      })
    clock.now += 60_000
    turnHosts.resumeWaiting('dev')
    for (let i = 0; i < 1_000 && waits.length === 0; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.equal(events.filter((event) => event === 'follow').length, 2)
    assert.equal(turnHosts.admits('dev', 't1'), true)
    assert.match(
      turnHosts.refuseCall('dev', call('t1', 'm', 'hi', 2_000_000)) ?? '',
      /token budget/,
    )
    assert.equal(turnHosts.refuseCall('dev', call('t1', 'small')), null)
    assert.match(turnHosts.refuseCall('dev', call('t1', 'other')) ?? '', /does not use other/)
    const now = clock.now
    clock.now = startedAt + 4 * 60 * 60_000 + 1
    assert.match(turnHosts.refuseCall('dev', call('t1', 'm')) ?? '', /time limit/)
    clock.now = now
  })

  it('sends a Stop made while the host was out of reach once it is back', async () => {
    const { hosts: turnHosts, events, deps } = hosts(connection().connection, 'host')
    const started = deps.start
    const reach = { ok: false }
    deps.start = (hostId): ReturnType<typeof started> =>
      reach.ok
        ? started(hostId)
        : Promise.resolve({ ok: false, reason: 'the host is out of reach' })
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now,
      models: ['m'],
    })
    assert.equal(turnHosts.stop('t1'), true)
    for (let i = 0; i < 50; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.ok(!events.includes('stop t1'))
    assert.deepEqual(turnHosts.runningThreadIds(), ['t1'])

    reach.ok = true
    turnHosts.resumeWaiting('dev')
    for (let i = 0; i < 1_000 && turnHosts.runningThreadIds().length > 0; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.ok(
      events.indexOf('stop t1') >= 0 && events.indexOf('stop t1') < events.indexOf('follow'),
    )
  })

  it('sends a Stop again when the line was lost just after it was sent', async () => {
    const looks = { unreadable: true }
    const base = connection(false, () => true)
    const conn: SshConnection = {
      ...base.connection,
      execArgv: (argv, options) =>
        looks.unreadable && (argv[2] ?? '').includes('prefixHash')
          ? Promise.resolve({ code: 1, stdout: '', stderr: 'gone' })
          : base.connection.execArgv(argv, options),
    }
    const { hosts: turnHosts, events, deps } = hosts(conn, 'host')
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now,
      models: ['m'],
    })
    // Sent, then the host cannot be read until the app stops looking.
    assert.equal(turnHosts.stop('t1'), true)
    for (let i = 0; i < 1_000 && !events.includes('stop t1'); i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    for (let i = 0; i < 200; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.deepEqual(turnHosts.runningThreadIds(), ['t1'])

    // Back: the Stop goes again before the turn is followed.
    looks.unreadable = false
    deps.wait = (): Promise<void> => new Promise<void>(() => undefined)
    turnHosts.resumeWaiting('dev')
    for (let i = 0; i < 1_000 && !events.includes('follow'); i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.equal(events.filter((event) => event === 'stop t1').length, 2)
    assert.ok(events.lastIndexOf('stop t1') < events.indexOf('follow'))
  })

  it('notes what a followed turn spends, and a relaunch goes on from it', async () => {
    const { hosts: turnHosts, deps } = hosts(connection(false, () => true).connection, 'host')
    const written: unknown[] = []
    deps.notes = {
      write: (_projectId, _threadId, note): Promise<void> => {
        written.push(note.spent)
        return Promise.resolve()
      },
      clear: (): Promise<void> => Promise.resolve(),
    }
    const waits: Array<() => void> = []
    deps.wait = (): Promise<void> =>
      new Promise<void>((resolve) => {
        waits.push(resolve)
      })
    // The last launch had spent most of the budget.
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now,
      models: ['m'],
      spent: 37_000_000,
    })
    turnHosts.resumeWaiting('dev')
    for (let i = 0; i < 1_000 && waits.length === 0; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.equal(turnHosts.admits('dev', 't1'), true)
    // Past the next step of the budget, the note is written again.
    assert.equal(turnHosts.refuseCall('dev', call('t1', 'm', 'hi', 2_000_000)), null)
    for (let i = 0; i < 20 && written.length === 0; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.equal(written.length, 1)
    assert.ok(typeof written[0] === 'number' && written[0] > 39_000_000)
    assert.match(
      turnHosts.refuseCall('dev', call('t1', 'm', 'hi', 2_000_000)) ?? '',
      /token budget/,
    )
  })

  it('keeps looking at a turn its host holds past its time limit, answering nothing', async () => {
    const looks = { held: false }
    const now = clock.now
    const admitted: boolean[] = []
    const run = hosts(connection(false, () => looks.held).connection, 'host', true, () => {
      looks.held = true
    })
    let waits = 0
    run.deps.wait = (): Promise<void> => {
      waits++
      // The turn goes past its four hours while the host still holds it.
      if (waits === 1) clock.now += 5 * 60 * 60_000
      admitted.push(run.hosts.admits('dev', 't1'))
      if (waits === 3) looks.held = false
      return Promise.resolve()
    }
    try {
      assert.equal(await run.hosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'host')
    } finally {
      clock.now = now
    }
    assert.deepEqual(admitted, [false, false, false])
    assert.ok(run.events.includes('settle t1'))
    assert.deepEqual(run.hosts.runningThreadIds(), [])
  })

  it('stops looking, in the end, at a host that never lets go', async () => {
    const now = clock.now
    const looks = { held: false, n: 0 }
    const run = hosts(connection(false, () => looks.held).connection, 'host', true, () => {
      looks.held = true
    })
    run.deps.wait = (): Promise<void> => {
      looks.n++
      clock.now += 60 * 60_000
      return Promise.resolve()
    }
    try {
      assert.equal(await run.hosts.run('dev', PROJECT, 't1', '{}', reviewed(''), NEEDS), 'host')
    } finally {
      clock.now = now
    }
    // Looked at until past eight hours, then held for the next connection, not settled.
    assert.equal(looks.n, 9)
    assert.ok(!run.events.includes('settle t1'))
    assert.deepEqual(run.hosts.runningThreadIds(), ['t1'])
  })

  it('only looks, past its time limit, whether the host let go of a turn', async () => {
    const { hosts: turnHosts, events } = hosts(connection().connection, 'host')
    turnHosts.awaitHost('dev', PROJECT, 't1', {
      hostId: 'dev',
      startedAt: clock.now - 5 * 60 * 60_000,
      models: ['m'],
    })
    turnHosts.resumeWaiting('dev')
    for (let i = 0; i < 50; i++)
      await new Promise<void>((resolve) => {
        queueMicrotask(resolve)
      })
    assert.ok(!events.includes('follow'))
    assert.ok(events.includes('settle t1'))
    assert.deepEqual(turnHosts.runningThreadIds(), [])
  })

  it('finds the SSH host of a project, and none for a local or missing one', () => {
    const projects = [
      { id: 'p1', name: 'Site', path: '/srv/site', sshHost: 'dev', worktreeMode: 'never' },
      { id: 'p4', path: 42 },
      { id: 'p2', name: 'Here', path: '/Users/me/here' },
      { id: 'p3', name: 'Gone', path: '/srv/gone', sshHost: 'dev', missing: true },
    ]
    assert.deepEqual(sshProjectOf(projects, 'p1'), {
      hostId: 'dev',
      project: { id: 'p1', name: 'Site', path: '/srv/site' },
    })
    assert.equal(sshProjectOf(projects, 'p2'), null)
    assert.equal(sshProjectOf(projects, 'p3'), null)
    assert.equal(sshProjectOf('not a list', 'p1'), null)
  })
})

describe("what an SSH host's worker is let do with coding agents", () => {
  const projects = [
    { id: 'on-dev', name: 'a', path: '/a', sshHost: 'dev' },
    { id: 'on-other', name: 'b', path: '/b', sshHost: 'other' },
    { id: 'here', name: 'c', path: '/c' },
  ]
  const read = {
    projects: (): unknown => projects,
    threads: (projectId: string): Promise<{ id: string }[]> =>
      Promise.resolve(projectId === 'on-dev' ? [{ id: 't1' }] : [{ id: 't9' }]),
  }

  it('keeps a thread given to its host as running here, with the note of its turn', async () => {
    const at = Date.now()
    await saveProjectThread('p-noted', {
      id: 't-noted',
      title: 't',
      status: 'idle',
      model: 'm',
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: at,
      updatedAt: at,
    })
    await noteHostTurn('p-noted', 't-noted', { hostId: 'dev', startedAt: at, models: ['m'] })
    assert.equal((await getThreadMeta('p-noted', 't-noted'))?.status, 'running')
    assert.equal((await readSshHostTurnNote('p-noted', 't-noted'))?.hostId, 'dev')
  })

  it("has the app let go only an agent of its own project's thread", async () => {
    assert.equal(await hostMayReleaseAgent('dev', 't1', 'on-dev', read), true)
    // A thread that is not that project's, another host's project, a project here, or none.
    assert.equal(await hostMayReleaseAgent('dev', 't9', 'on-dev', read), false)
    assert.equal(await hostMayReleaseAgent('dev', 't9', 'on-other', read), false)
    assert.equal(await hostMayReleaseAgent('dev', 't9', 'here', read), false)
    assert.equal(await hostMayReleaseAgent('dev', 't1', undefined, read), false)
  })

  it('is given an agent only with coding agents on the remote machine turned on', async () => {
    await setSetting('registeredAcpAgents', [
      { id: 'host-agent', title: 'Agent', command: 'agent-acp', enabled: true },
    ])
    await setSetting('acpOverSshEnabled', false)
    assert.ok('cannot' in (sshHostAgentFor('acp:host-agent') ?? {}))
    await setSetting('acpOverSshEnabled', true)
    assert.deepEqual(sshHostAgentFor('acp:host-agent'), {
      agent: { id: 'host-agent', title: 'Agent', command: 'agent-acp', enabled: true },
    })
    await setSetting('acpOverSshEnabled', false)
  })
})
