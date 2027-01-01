import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { TaskSupervisor } from '../supervisor/task-supervisor.ts'
import { FileSupervisedTaskStore } from '../supervisor/task-store.ts'
import { fakeRecord } from './container-run-record.test-support.ts'
import { CONTAINER_RUN_HANDLER, ContainerRunService } from './container-run-service.ts'
import { readRunHost, runHostFilePath, type ListedRunHost } from './run-host.ts'
import { followHost, runThroughHost, type RunHostClientDependencies } from './run-host-client.ts'
import { orphanedRuntimes, type OrphanSweep } from './thread-container.ts'

const host: ListedRunHost = {
  runtimeId: 'run-fake',
  pid: 24,
  socket: 'in-memory',
  projectId: 'project',
  state: 'live',
  display: {
    threadId: 'thread',
    startedAt: 1,
    prompt: 'Keep this work',
    model: 'test',
    egressAllowlist: [],
    credential: 'host',
    checkout: null,
    continuedFrom: null,
  },
}
const record = fakeRecord('thread')
type Connect = NonNullable<RunHostClientDependencies['connect']>

// The same server stays up. Its first connection can fail or close mid-run.
function server(first: 'refused' | 'dropped' | 'unknown', attempts: string[]): Connect {
  return (path, _schema, message, close, failed) => {
    attempts.push(path)
    if (attempts.length === 1 && first !== 'dropped') {
      failed?.(first === 'refused' ? 'not-private' : 'error')
      return Promise.resolve(null)
    }
    return Promise.resolve({
      send: (line) => {
        if (line.t === 'attach') {
          if (attempts.length === 1) close()
          else message({ t: 'done', record })
        }
      },
      close: () => undefined,
    })
  }
}

async function relaunch(
  t: TestContext,
  first: 'refused' | 'dropped' | 'unknown',
  states: Array<ListedRunHost | null>,
): Promise<{
  service: ContainerRunService
  attempts: string[]
  actions: string[]
  task: () => string | undefined
  settled: Promise<undefined>
}> {
  const root = await mkdtemp(join(tmpdir(), 'recover-host-'))
  const supervisor = new TaskSupervisor({
    store: new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: root }),
  })
  const { taskId } = await supervisor.adoptRunning(
    {
      projectId: 'project',
      threadId: 'thread',
      handler: CONTAINER_RUN_HANDLER,
      provenance: 'user',
      trigger: { kind: 'immediate' },
      permissionSnapshot: {
        capturedAt: 1,
        autoRunSandboxCommands: false,
        projectSandboxEnabled: false,
        executionRoot: root,
        workspaceTargetKind: 'local',
      },
      reapproveOnWake: true,
      concurrencyClass: CONTAINER_RUN_HANDLER,
      maxAttempts: 1,
    },
    host.runtimeId,
  )
  const attempts: string[] = []
  const actions: string[] = []
  const connect = server(first, attempts)
  const disconnected = Promise.withResolvers<undefined>()
  const settled = Promise.withResolvers<undefined>()
  const service = new ContainerRunService({
    listHosts: (): Promise<ListedRunHost[]> => Promise.resolve([host]),
    recheckHost: (): Promise<ListedRunHost | null> => Promise.resolve(states.shift() ?? null),
    followHost: (current, options): Promise<typeof record> =>
      followHost(current.socket, options, { connect }),
    stop: (): Promise<'removed'> => {
      actions.push('stop')
      return Promise.resolve('removed')
    },
    releaseLost: (id): Promise<'removed'> => {
      actions.push('release ' + id)
      return Promise.resolve('removed')
    },
    forgetHost: (row): Promise<void> => {
      actions.push('forget ' + row.runtimeId)
      settled.resolve(undefined)
      return Promise.resolve()
    },
    sweepWanted: (): boolean => true,
    sweep: (_engines, keep): Promise<OrphanSweep> => {
      const result = orphanedRuntimes([], ['run-other', host.runtimeId], 0, keep)
      return Promise.resolve({ removed: result.candidates, skipped: result.running, failed: [] })
    },
  })
  const uninstall = service.installSupervisor(supervisor)
  t.after(async () => {
    await service.stopAll(true)
    uninstall()
    await supervisor.shutdown()
    await rm(root, { recursive: true, force: true })
  })
  service.onChanged((progress) => {
    if (progress.log.some((line) => /disconnect|reconnect|lost contact/i.test(line)))
      disconnected.resolve(undefined)
  })
  const task = (): string | undefined => supervisor.get('project', taskId)?.state
  service.onSettled(() => {
    actions.push('settled ' + String(task()))
  })
  assert.deepEqual(await service.reattach(), ['thread'])
  await Promise.race([disconnected.promise, settled.promise])
  return { service, attempts, actions, task, settled: settled.promise }
}

for (const first of ['refused', 'dropped', 'unknown'] as const) {
  it(
    'keeps the workspace and supervisor when a live host connection is ' + first,
    { timeout: 9000 },
    async (t) => {
      const run = await relaunch(t, first, [host])
      assert.deepEqual(run.actions, [])
      assert.equal(run.task(), 'running')
      assert.equal(run.service.isActive('thread'), true)
      assert.deepEqual(await run.service.sweepOrphans(), {
        removed: ['run-other'],
        skipped: ['run-fake'],
        failed: [],
      })
      await run.settled
      assert.deepEqual(run.actions, ['settled completed', 'forget run-fake'])
      assert.deepEqual(run.attempts, ['in-memory', 'in-memory'])
      assert.equal(run.service.get('thread')?.record?.runtimeId, host.runtimeId)
    },
  )
}

it(
  'does not tear down a missing or replaced host, and recovers the original final record',
  { timeout: 12000 },
  async (t) => {
    const run = await relaunch(t, 'unknown', [
      null,
      { ...host, pid: 25, state: 'lost' },
      { ...host, state: 'ended', ended: { t: 'done', record } },
    ])
    await run.settled
    assert.deepEqual(run.actions, ['settled completed', 'forget run-fake'])
    assert.deepEqual(run.attempts, ['in-memory'])
  },
)

it('releases once after the same worker is confirmed gone', { timeout: 9000 }, async (t) => {
  const run = await relaunch(t, 'unknown', [{ ...host, state: 'lost' }])
  assert.deepEqual(run.actions, [])
  await run.settled
  assert.deepEqual(run.actions, ['release run-fake', 'settled failed', 'forget run-fake'])
  assert.equal(run.task(), 'failed')
})

it('keeps the record when quitting during reconnect', { timeout: 5000 }, async (t) => {
  const run = await relaunch(t, 'unknown', [])
  await run.service.stopAll(true)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(run.actions, [])
  assert.equal(run.task(), 'running')
  assert.equal(run.attempts.length, 1)
})

it('does not kill a newly started worker on connection loss', { timeout: 9000 }, async () => {
  let kills = 0
  let starts = 0
  const attempts: string[] = []
  const result = await runThroughHost(
    {
      runtimeId: host.runtimeId,
      projectId: host.projectId,
      display: host.display,
      model: 'test',
      useAgentLogin: false,
      base: {
        workspace: 'in-memory',
        threadId: 'thread',
        prompt: 'Keep this work',
        budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
        egressAllowlist: [],
        image: 'test',
        engine: 'docker',
      },
    },
    {},
    {
      writeRequest: () => Promise.resolve('in-memory'),
      launch: () => {
        starts += 1
        return Promise.resolve({
          kill: () => {
            kills += 1
          },
          exited: new Promise<void>(() => undefined),
        })
      },
      socketPath: () => host.socket,
      connectTimeoutMs: 0,
      connect: server('dropped', attempts),
    },
  )
  assert.equal(result.runtimeId, host.runtimeId)
  assert.equal(kills, 0)
  assert.equal(starts, 1)
  assert.equal(attempts.length, 2)
})

it('uses only a complete matching host record and affirmative exit evidence', async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'host-file-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  await mkdir(join(profile, 'container-hosts'))
  const file = runHostFilePath(profile, host.runtimeId)
  const lookup = (alive: (pid: number) => boolean): Promise<ListedRunHost | null> =>
    readRunHost(profile, host.runtimeId, alive)
  assert.equal(await lookup(() => false), null)
  await writeFile(file, '{')
  assert.equal(await lookup(() => false), null)
  assert.equal(await readFile(file, 'utf8'), '{')
  await writeFile(file, JSON.stringify({ ...host, runtimeId: 'run-someone-else' }))
  assert.equal(await lookup(() => false), null)
  await writeFile(file, JSON.stringify(host))
  assert.equal((await lookup((pid) => pid === host.pid))?.state, 'live')
  assert.equal(
    (
      await lookup(() => {
        throw Object.assign(new Error('unknown'), { code: 'EAGAIN' })
      })
    )?.state,
    'live',
  )
  assert.equal(
    (
      await lookup(() => {
        throw Object.assign(new Error('gone'), { code: 'ESRCH' })
      })
    )?.state,
    'lost',
  )
  await writeFile(
    file,
    JSON.stringify({ ...host, ended: { t: 'failed', error: 'already finished' } }),
  )
  assert.equal((await lookup(() => false))?.state, 'ended')
})
