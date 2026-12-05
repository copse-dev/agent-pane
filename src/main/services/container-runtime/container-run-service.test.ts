import type { SubagentMessage } from '@shared/types'
import type { ContainerRunRequest } from '@shared/types/container-run.ts'
import type { SupervisedTaskMeta } from '@shared/supervisor/task-schema.ts'
import { TaskSupervisor } from '../supervisor/task-supervisor.ts'
import { FileSupervisedTaskStore } from '../supervisor/task-store.ts'
import { after, before, describe, it, beforeEach, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContainerRunProgress } from '@shared/types/container-run.ts'
import type { ThreadExecutionContext } from '../thread-execution-context.ts'
import { deleteApiKey, setApiKey, setSetting } from '../storage/settings.ts'
import { storageSet } from '../storage/storage.ts'
import { RunHostLostError } from './run-host-client.ts'
import type { ApprovalResponse } from '../approval.ts'
import type { RunAttendance } from './run-control.ts'
import { ContainerRunService, judgeRun } from './container-run-service.ts'
import type { loadRunForContinuation } from './thread-container.ts'
import type { OrphanSweep } from './thread-container.ts'
import type { ThreadContainerRecord, ThreadContainerRequest } from './thread-container.ts'
import type { ThreadContainerEngine } from './container-engine.ts'
import { installInMemorySecretCipher } from '../storage/secret-cipher.test-support.ts'
import { fakeRecord } from './container-run-record.test-support.ts'
import type { ContainerRunHostRequest, ListedRunHost } from './run-host.ts'
import { RunHostDetached } from './run-host-client.ts'

installInMemorySecretCipher()

const PROJECT = 'container-run-project'
const THREAD = 'container-run-thread'
const originalProfile = process.env['COPSE_DIR']
let profile = ''
before(() => {
  profile = mkdtempSync(join(tmpdir(), 'copse-container-service-profile-'))
  process.env['COPSE_DIR'] = profile
})
after(() => {
  if (originalProfile === undefined) delete process.env['COPSE_DIR']
  else process.env['COPSE_DIR'] = originalProfile
  rmSync(profile, { recursive: true, force: true })
})

/** A resolver that answers with one checkout, like the supervisor's injection. */
function checkoutAt(
  root: string,
  mode: 'shared' | 'worktree' = 'shared',
  branch = 'main',
): (projectId: string, threadId: string) => Promise<ThreadExecutionContext> {
  return (projectId: string, threadId: string): Promise<ThreadExecutionContext> =>
    Promise.resolve({
      projectId,
      threadId,
      projectRoot: root,
      root,
      checkoutMode: mode,
      branch,
    })
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function initRepo(dir: string): void {
  git(dir, ['init', '--quiet', '--initial-branch=main'])
  git(dir, ['config', 'user.name', 'test'])
  git(dir, ['config', 'user.email', 'test@copse.invalid'])
  writeFileSync(join(dir, 'README.md'), 'project\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '--quiet', '-m', 'project commit'])
}

let root = ''

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'copse-run-service-'))
  // A real checkout: a container run carries the work in as a git snapshot, so
  // the service refuses a root git cannot snapshot.
  initRepo(root)
  process.env['COPSE_WORKSPACE_DIR'] = join(root, 'store')
  storageSet('projects', [{ id: PROJECT, path: root }])
  storageSet('activeProjectId', PROJECT)
  setApiKey('anthropic', 'sk-ant-test')
  // Saving a key also reflects it into this session's environment; a key saved
  // in an earlier launch is only in settings, which is the case under test.
  delete process.env['ANTHROPIC_API_KEY']
  await setSetting('localServerUrl', '')
  await setSetting('containerRunsEnabled', true)
})

process.on('exit', () => {
  rmSync(root, { recursive: true, force: true })
})

const noSweep = (): Promise<OrphanSweep> =>
  Promise.resolve({ removed: [], skipped: [], failed: [] })
/** The adoption seam: no git; records what it was asked to apply. */
function adoptSpy(): {
  calls: Array<[string, string, string]>
  adopt: (
    workspace: string,
    ref: string,
    base: string,
  ) => Promise<{ applied: string[]; alreadyApplied: number }>
} {
  const calls: Array<[string, string, string]> = []
  return {
    calls,
    adopt: (workspace, ref, base): Promise<{ applied: string[]; alreadyApplied: number }> => {
      calls.push([workspace, ref, base])
      return Promise.resolve({ applied: ['abc agent: did it'], alreadyApplied: 0 })
    },
  }
}
const noRecordOnDisk = (): null => null
const noContinuationOnDisk = (): null => null

describe('ContainerRunService', () => {
  it('hands a run to its host process with plain data only', async () => {
    const hosted: ContainerRunHostRequest[] = []
    let inApp = 0
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      keysOpenOutsideApp: (): boolean => true,
      run: (request): Promise<ThreadContainerRecord> => {
        inApp += 1
        return Promise.resolve(fakeRecord(request.prompt))
      },
      runHost: (request, options): Promise<ThreadContainerRecord> => {
        hosted.push(request)
        options.onPhase?.('running')
        return Promise.resolve(fakeRecord(request.base.prompt))
      },
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Fix the lint backlog',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    const finished = await waitFor(service, THREAD, (p) => p.phase === 'finished')
    assert.equal(inApp, 0)
    const request = hosted.at(0)
    assert.ok(request)
    assert.equal(request.model, 'claude-sonnet-4-6')
    assert.equal(request.projectId, PROJECT)
    assert.equal(request.runtimeId, finished.runtimeId)
    assert.equal(request.base.workspace, root)
    assert.deepEqual(request.base.egressAllowlist, ['inference.copse.internal:443'])
    // Everything handed over survives a trip through JSON: no factory, no key.
    assert.deepEqual(JSON.parse(JSON.stringify(request)), request)
    assert.ok(!JSON.stringify(request).includes('sk-ant-test'))
  })

  it('keeps a run in the app when a stored key only the app can open', async () => {
    let hosted = 0
    let inApp = 0
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      keysOpenOutsideApp: (): boolean => false,
      run: (request): Promise<ThreadContainerRecord> => {
        inApp += 1
        return Promise.resolve(fakeRecord(request.prompt))
      },
      runHost: (request): Promise<ThreadContainerRecord> => {
        hosted += 1
        return Promise.resolve(fakeRecord(request.base.prompt))
      },
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Fix the lint backlog',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    assert.equal(hosted, 0)
    assert.equal(inApp, 1)
  })

  it('cleans up after a run host it lost', async () => {
    const released: string[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      releaseLost: (runtimeId): Promise<'removed'> => {
        released.push(runtimeId)
        return Promise.resolve('removed')
      },
      keysOpenOutsideApp: (): boolean => true,
      run: (): Promise<ThreadContainerRecord> => Promise.reject(new Error('not in the app')),
      runHost: (): Promise<ThreadContainerRecord> =>
        Promise.reject(new RunHostLostError('The run host stopped before the run finished')),
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Fix the lint backlog',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    const settled = await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.equal(released.length, 1)
    assert.equal(released[0], settled.runtimeId)
  })

  it('starts nothing while the experimental setting is off', async () => {
    await setSetting('containerRunsEnabled', false)
    let runs = 0
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        runs += 1
        return Promise.resolve(fakeRecord(request.prompt))
      },
    })
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'work',
        model: 'claude-sonnet-4-6',
        budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
      }),
      /Settings › Experimental/,
    )
    assert.equal(runs, 0)
    assert.equal(service.get(THREAD), null)
  })

  it('resolves the provider, keeps the key out of the host environment, and publishes progress to the record', async () => {
    const seen: ThreadContainerRequest[] = []
    const envBefore = new Set(Object.keys(process.env))
    const envDuringRun: string[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request, options): Promise<ThreadContainerRecord> => {
        seen.push(request)
        // Whatever the runner or a terminal spawns meanwhile inherits this.
        envDuringRun.push(
          ...Object.entries(process.env)
            .filter(([name, value]) => !envBefore.has(name) || value === 'sk-ant-test')
            .map(([name]) => name),
        )
        options?.onLog?.('Starting with arbitrary diagnostic wording')
        options?.onPhase?.('running')
        options?.onPhase?.('collecting')
        return Promise.resolve(fakeRecord(request.prompt))
      },
    })
    const phases: string[] = []
    service.onChanged((progress) => phases.push(progress.phase))
    const first = await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: ' Fix the lint backlog ',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    assert.equal(first.phase, 'preparing')
    assert.deepEqual(first.egressAllowlist, ['inference.copse.internal:443'])

    const finished = await waitFor(service, THREAD, (p) => p.phase === 'finished')
    assert.equal(seen.length, 1)
    const request = seen[0]
    assert.ok(request)
    assert.equal(request.workspace, root)
    assert.equal(request.threadId, THREAD, 'the record names the desktop thread, for follow-ups')
    assert.equal(request.prompt, 'Fix the lint backlog')
    assert.equal(request.provider, undefined)
    assert.ok(request.hostInference)
    assert.equal(request.contextWindow, 1_000_000)
    assert.equal(request.apiKey, undefined)
    assert.equal(first.credential, 'host')
    assert.deepEqual(envDuringRun, [])
    assert.ok(!Object.values(process.env).includes('sk-ant-test'))
    assert.ok(finished.record)
    assert.equal(finished.record.carryOut.ref, 'refs/copse/runs/run-fake')
    // Repeats are ordinary — the checkout lands while the run is still
    // preparing — so compare the order the phases first appear in.
    const ordered = phases.filter((phase, index) => phase !== phases[index - 1])
    assert.deepEqual(ordered, [
      'preparing',
      'building-image',
      'starting',
      'running',
      'collecting',
      'finished',
    ])
    assert.equal(finished.error, null)
    assert.equal(service.isActive(THREAD), false)
  })

  it('sweeps orphans through its dependency at start, and treats no Docker as nothing to sweep', async () => {
    const swept = new ContainerRunService({
      sweep: (): Promise<OrphanSweep> =>
        Promise.resolve({ removed: ['run-old'], skipped: ['run-live'], failed: [] }),
      sweepWanted: (): boolean => true,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => Promise.resolve(fakeRecord(request.prompt)),
    })
    assert.deepEqual(await swept.sweepOrphans(), {
      removed: ['run-old'],
      skipped: ['run-live'],
      failed: [],
    })
    const noDocker = new ContainerRunService({
      sweep: (): Promise<OrphanSweep> => Promise.reject(new Error('docker: command not found')),
      sweepWanted: (): boolean => true,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => Promise.resolve(fakeRecord(request.prompt)),
    })
    assert.equal(await noDocker.sweepOrphans(), null)
  })

  it('sweeps once per app session, and not at all for a profile that never ran a container', async () => {
    let sweeps = 0
    const deps = {
      sweep: (): Promise<OrphanSweep> => {
        sweeps += 1
        return Promise.resolve({ removed: [], skipped: [], failed: [] })
      },
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request: ThreadContainerRequest): Promise<ThreadContainerRecord> =>
        Promise.resolve(fakeRecord(request.prompt)),
    }
    const unused = new ContainerRunService({ ...deps, sweepWanted: (): boolean => false })
    assert.equal(await unused.sweepOrphans(), null)
    assert.equal(sweeps, 0, 'the feature is off and nothing was ever run: Docker is not started')

    const used = new ContainerRunService({ ...deps, sweepWanted: (): boolean => true })
    // A second window must not sweep again: it could take a run this session
    // has created, and not yet started, for an orphan.
    const [first, second] = await Promise.all([used.sweepOrphans(), used.sweepOrphans()])
    await used.sweepOrphans()
    assert.equal(sweeps, 1)
    assert.deepEqual(first, second)
  })

  it('admits the package registry, and asks the runner to install, only when the run opts in', async () => {
    const seen: ThreadContainerRequest[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        return Promise.resolve(fakeRecord(request.prompt))
      },
    })
    await service.start({
      projectId: PROJECT,
      threadId: 'install-on',
      prompt: 'install-on',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
      installDependencies: true,
    })
    await waitFor(service, 'install-on', (p) => p.phase === 'finished')
    await service.start({
      projectId: PROJECT,
      threadId: 'install-off',
      prompt: 'install-off',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    await waitFor(service, 'install-off', (p) => p.phase === 'finished')
    const [withInstall, without] = seen
    assert.ok(withInstall && without)
    assert.equal(withInstall.installDependencies, true)
    assert.ok(withInstall.egressAllowlist.includes('registry.npmjs.org:443'))
    assert.ok(withInstall.egressAllowlist.includes('github.com:443'))
    assert.equal(without.installDependencies, undefined)
    assert.ok(!without.egressAllowlist.includes('registry.npmjs.org:443'))
    assert.ok(!without.egressAllowlist.some((origin) => origin.includes('github')))
  })

  it('runs an ACP agent under its vendor key on its own domains, with no provider', async () => {
    await setSetting('registeredAcpAgents', [
      { id: 'claude-acp', title: 'Claude', command: 'claude-agent-acp', enabled: true },
    ])
    const seen: ThreadContainerRequest[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        assert.equal(request.apiKey, 'sk-ant-test')
        return Promise.resolve(fakeRecord(request.prompt))
      },
    })
    const first = await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Tidy the README',
      model: 'acp:claude-acp#claude-opus-5',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    assert.ok(first.egressAllowlist.includes('*.anthropic.com:443'))
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    const request = seen[0]
    assert.ok(request)
    assert.equal(request.model, 'acp:claude-acp#claude-opus-5')
    assert.equal(request.provider, undefined)
    assert.ok(request.acp)
    assert.equal(request.acp.agent.id, 'claude-acp')
    assert.equal(request.acp.keyEnvName, 'ANTHROPIC_API_KEY')
    await setSetting('registeredAcpAgents', [])
  })

  it('carries the sign-in in, and no key, when the user opts in for a keyless Codex', async () => {
    await setSetting('registeredAcpAgents', [
      { id: 'codex-acp', title: 'Codex', command: 'codex-acp', enabled: true },
    ])
    const seen: ThreadContainerRequest[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        return Promise.resolve({ ...fakeRecord(request.prompt), credential: { login: ['.codex'] } })
      },
    })
    const base = {
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Tidy the README',
      model: 'acp:codex-acp',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    }
    // Without the opt-in the start is refused, and the refusal names both ways in.
    await assert.rejects(service.start(base), /OpenAI API key in Settings, or your Codex sign-in/)
    const first = await service.start({ ...base, useAgentLogin: true })
    assert.equal(first.credential, 'login')
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    const request = seen[0]
    assert.ok(request)
    assert.equal(request.apiKey, undefined)
    assert.deepEqual(request.acp?.login, { files: ['.codex/auth.json'] })
    await setSetting('registeredAcpAgents', [])
  })

  it('stops a live run on request, force-removing its container, and says who stopped it', async () => {
    const stopped: string[] = []
    const pending: { release: (() => void) | null } = { release: null }
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (runtimeId): Promise<'removed'> => {
        stopped.push(runtimeId)
        // The runner's wait settles once the container is gone: no result.
        pending.release?.()
        return Promise.resolve('removed')
      },
      run: (request, options): Promise<ThreadContainerRecord> =>
        new Promise((resolve) => {
          options?.onLog?.('Starting with arbitrary diagnostic wording')
          options?.onPhase?.('running')
          pending.release = (): void => {
            resolve({ ...fakeRecord(request.prompt), result: null, teardown: 'already-gone' })
          }
        }),
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    const running = await waitFor(service, THREAD, (p) => p.phase === 'running')
    assert.ok(running.runtimeId)
    const snapshot = await service.stop(THREAD)
    assert.deepEqual(stopped, [running.runtimeId])
    assert.ok(snapshot?.log.some((line) => line.includes('stop requested by the user')))
    const done = await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.equal(done.error, 'Stopped by you before the guest finished')
    assert.equal(done.stoppedByUser, true, 'a stop reads as a stop, not a failure')
    assert.equal(service.isActive(THREAD), false)
    // Stopping a run that is not live is a no-op that reports the state.
    assert.equal((await service.stop(THREAD))?.phase, 'failed')
  })

  it('shows what the turn has come to while it runs, and lets the record take over at the end', async () => {
    const pending: { release: (() => void) | null } = { release: null }
    let watch: ((messages: SubagentMessage[]) => void) | undefined
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      run: (request, options): Promise<ThreadContainerRecord> =>
        new Promise((resolve) => {
          watch = options?.onTranscript
          options?.onPhase?.('running')
          pending.release = (): void => {
            resolve({
              ...fakeRecord(request.prompt),
              transcript: [{ id: 'g1', role: 'assistant', content: 'Done.', toolCalls: [] }],
            })
          }
        }),
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    await waitFor(service, THREAD, (p) => p.phase === 'running')
    assert.ok(watch)
    const live = { id: 'guest-1', role: 'assistant' as const, content: 'Reading', toolCalls: [] }
    watch([live])
    assert.deepEqual(service.get(THREAD)?.transcript, [live])

    pending.release?.()
    const done = await waitFor(service, THREAD, (p) => p.phase === 'finished')
    assert.ok((done.record?.transcript.length ?? 0) > 0)
    assert.deepEqual(done.transcript, [], 'the record carries the turn now')
    watch([{ ...live, content: 'late' }])
    assert.deepEqual(service.get(THREAD)?.transcript, [], 'nothing is watched after the end')
  })

  it("answers a run's questions in the window only while the user says so, filed under its thread", async () => {
    const pending: { release: (() => void) | null } = { release: null }
    const asked: Array<{ projectId: string; threadId: string; title: string }> = []
    let attendance: RunAttendance | undefined
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      askWindow: (owner, request): Promise<ApprovalResponse> => {
        asked.push({ ...owner, title: request.title })
        return Promise.resolve({ approved: true, remember: false, resolution: 'user' })
      },
      run: (request, options): Promise<ThreadContainerRecord> =>
        new Promise((resolve) => {
          attendance = options?.attendance
          options?.onPhase?.('running')
          pending.release = (): void => {
            resolve(fakeRecord(request.prompt))
          }
        }),
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    await waitFor(service, THREAD, (p) => p.phase === 'running')
    assert.ok(attendance)
    const seen: boolean[] = []
    attendance.subscribe((on) => seen.push(on))
    const request = { title: 'Run git push', body: 'git push', type: 'shell' as const }
    const signal = new AbortController().signal

    assert.equal(attendance.attended(), false, 'a run starts unattended')
    assert.equal((await attendance.ask(request, signal)).resolution, 'unavailable')
    assert.equal(service.attend(THREAD, true)?.attended, true)
    assert.equal((await attendance.ask(request, signal)).approved, true)
    assert.deepEqual(asked, [{ projectId: PROJECT, threadId: THREAD, title: 'Run git push' }])

    pending.release?.()
    const done = await waitFor(service, THREAD, (p) => p.phase === 'finished')
    assert.equal(done.attended, false, 'nobody answers a run that is over')
    assert.deepEqual(seen, [true, false])
    assert.equal(service.attend(THREAD, true)?.attended, false)
  })

  it('sends a live run a follow-up while its link is up, and refuses one otherwise', async () => {
    const pending: { release: (() => void) | null } = { release: null }
    const followUps: string[] = []
    let link: ((send: ((text: string) => Promise<boolean>) | null) => void) | undefined
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      run: (request, options): Promise<ThreadContainerRecord> =>
        new Promise((resolve) => {
          link = options?.onFollowUps
          options?.onPhase?.('running')
          pending.release = (): void => {
            link?.(null)
            resolve(fakeRecord(request.prompt))
          }
        }),
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    await waitFor(service, THREAD, (p) => p.phase === 'running')
    assert.equal(await service.followUp(THREAD, 'before the link'), false)
    link?.((text) => {
      followUps.push(text)
      return Promise.resolve(true)
    })
    assert.equal(await service.followUp(THREAD, 'Now add a test'), true)
    assert.deepEqual(followUps, ['Now add a test'])
    assert.match(service.get(THREAD)?.log.at(-1) ?? '', /follow-up from the window queued/)

    pending.release?.()
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    assert.equal(await service.followUp(THREAD, 'after the run'), false)
    assert.deepEqual(followUps, ['Now add a test'])
  })

  it("hands the runner the guest-facing name for a server on the desktop's loopback", async () => {
    await setSetting('localServerUrl', 'http://127.0.0.1:1234/v1')
    const seen: ThreadContainerRequest[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        return Promise.resolve(fakeRecord(request.prompt))
      },
    })
    const started = await service.start({
      projectId: PROJECT,
      threadId: 'loopback',
      prompt: 'loopback',
      model: 'lmstudio:qwen3',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    assert.deepEqual(started.egressAllowlist, ['inference.copse.internal:443'])
    await waitFor(service, 'loopback', (p) => p.phase === 'finished')
    const request = seen[0]
    assert.ok(request)
    assert.equal(request.provider, undefined)
    assert.equal(request.egressResolve, undefined)
    assert.equal(request.apiKey, undefined)
    assert.ok(request.hostInference)
  })

  it('honours a stop asked for before the container exists', async () => {
    // The snapshot and bundle of a large checkout take a while; a stop in that
    // window has no container to remove, so the runner is told through its
    // signal and refuses to create one.
    const pending: { release: (() => void) | null } = { release: null }
    const stopped: string[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (runtimeId): Promise<'already-gone'> => {
        stopped.push(runtimeId)
        return Promise.resolve('already-gone')
      },
      run: (request, options): Promise<ThreadContainerRecord> =>
        new Promise((resolve, reject) => {
          options?.onLog?.('[thread-container] carry-in abc123 as refs/copse/carry-in/x')
          pending.release = (): void => {
            if (options?.signal?.aborted) {
              reject(new Error('Stopped by you before the container started'))
              return
            }
            resolve(fakeRecord(request.threadId ?? 'none'))
          }
        }),
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    const starting = await waitFor(service, THREAD, (p) => p.phase === 'starting')
    assert.ok(starting.runtimeId)
    await service.stop(THREAD)
    assert.deepEqual(stopped, [starting.runtimeId], 'the force-remove is still tried')
    pending.release?.()
    const done = await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.equal(done.error, 'Stopped by you before the container started')
    assert.equal(service.isActive(THREAD), false)
  })

  it('shares an image build across concurrent threads and retries after a failed build', async () => {
    let builds = 0
    const preparation = Promise.withResolvers<undefined>()
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => {
        builds += 1
        return builds === 1 ? preparation.promise : Promise.resolve()
      },
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> =>
        Promise.resolve(fakeRecord(request.threadId ?? THREAD)),
    })
    const request: ContainerRunRequest = {
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    }
    await Promise.all([
      service.start(request),
      service.start({ ...request, threadId: 'another-thread' }),
    ])
    assert.equal(builds, 1)
    preparation.reject(new Error('image build failed'))
    await waitFor(service, THREAD, (progress) => progress.phase === 'failed')
    await waitFor(service, 'another-thread', (progress) => progress.phase === 'failed')
    await service.start(request)
    await waitFor(service, THREAD, (progress) => progress.phase === 'finished')
    assert.equal(builds, 2)
  })

  it('reserves the thread before provider resolution yields', async () => {
    const seen: ThreadContainerRequest[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        return Promise.resolve(fakeRecord(request.threadId ?? THREAD))
      },
    })
    const request: ContainerRunRequest = {
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    }
    const first = service.start(request)
    assert.equal(service.isActive(THREAD), true)
    await assert.rejects(service.start(request), /already has a container run/)
    await first
    await waitFor(service, THREAD, (progress) => progress.phase === 'finished')
    assert.equal(seen.length, 1)

    deleteApiKey('anthropic')
    deleteApiKey('openai')
    await assert.rejects(
      service.start({ ...request, model: 'mystery' }),
      /cannot resolve a provider/,
    )
    assert.equal(service.isActive(THREAD), false)
    setApiKey('anthropic', 'sk-ant-test')
    await service.start(request)
    await waitFor(service, THREAD, (progress) => progress.phase === 'finished')
    assert.equal(seen.length, 2)
  })

  it('refuses a second run while one is live, and reports a failed run', async () => {
    const pending: { release: (() => void) | null } = { release: null }
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (): Promise<ThreadContainerRecord> =>
        new Promise((_resolve, reject) => {
          pending.release = (): void => {
            reject(new Error('docker exploded'))
          }
        }),
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    await waitFor(service, THREAD, (p) => p.phase === 'starting')
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'again',
        model: 'claude-sonnet-4-6',
        budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
      }),
      /already has a container run/,
    )
    assert.ok(pending.release)
    pending.release()
    const failed = await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.equal(failed.error, 'docker exploded')
  })

  it('refuses a remote project and an unresolvable model before touching Docker', async () => {
    storageSet('projects', [{ id: PROJECT, path: root, sshHost: 'box' }])
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.reject(new Error('must not be called')),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      run: (): Promise<ThreadContainerRecord> => Promise.reject(new Error('must not be called')),
    })
    const base = {
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    }
    await assert.rejects(service.start({ ...base, model: 'claude-sonnet-4-6' }), /SSH host/)
    storageSet('projects', [{ id: PROJECT, path: root }])
    // An id no provider claims goes wherever a key exists, as it does on the
    // desktop; without one there is nowhere for it to go.
    deleteApiKey('anthropic')
    deleteApiKey('openai')
    await assert.rejects(service.start({ ...base, model: 'mystery' }), /cannot resolve a provider/)
    assert.equal(service.get(THREAD), null)
  })
})

describe('ContainerRunService checkout resolution', () => {
  it("carries in the thread's worktree, not the project checkout", async () => {
    // A project checkout and a thread worktree holding different commits and
    // different uncommitted edits: snapshotting the project root would run the
    // wrong branch and lose the thread's work.
    const worktree = join(root, '..', `${PROJECT}-worktree`)
    // A fixed path beside the temp root: a run that died mid-test leaves it
    // behind, and `worktree add` refuses a directory that exists.
    rmSync(worktree, { recursive: true, force: true })
    git(root, ['worktree', 'add', '--quiet', '-b', 'thread/work', worktree])
    writeFileSync(join(worktree, 'thread.txt'), 'thread commit\n')
    git(worktree, ['add', '-A'])
    git(worktree, ['commit', '--quiet', '-m', 'thread commit'])
    writeFileSync(join(worktree, 'wip.txt'), 'uncommitted in the worktree\n')
    const projectHead = git(root, ['rev-parse', 'HEAD'])
    const worktreeHead = git(worktree, ['rev-parse', 'HEAD'])
    assert.notEqual(projectHead, worktreeHead)

    const seen: ThreadContainerRequest[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      resolveContext: checkoutAt(worktree, 'worktree', 'thread/work'),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        return Promise.resolve(fakeRecord(request.prompt))
      },
    })
    const progress = await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'work',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    assert.equal(seen[0]?.workspace, worktree)
    assert.deepEqual(progress.checkout, {
      root: worktree,
      mode: 'worktree',
      branch: 'thread/work',
    })
    rmSync(worktree, { recursive: true, force: true })
  })

  it('refuses a checkout git cannot snapshot, and frees the thread to try again', async () => {
    // A directory with no git repository in it: no snapshot is possible.
    const notARepo = mkdtempSync(join(tmpdir(), 'copse-not-a-repo-'))
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      resolveContext: checkoutAt(notARepo),
      ensureImage: (): Promise<void> => Promise.reject(new Error('must not be called')),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      run: (): Promise<ThreadContainerRecord> => Promise.reject(new Error('must not be called')),
    })
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'work',
        model: 'claude-sonnet-4-6',
        budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
      }),
      /not a git checkout/,
    )
    // The slot the start claimed is released, so the thread is not wedged.
    assert.equal(service.get(THREAD), null)
    assert.equal(service.isActive(THREAD), false)
    rmSync(notARepo, { recursive: true, force: true })
  })

  it('propagates a broken worktree instead of falling back to the project root', async () => {
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      resolveContext: (): Promise<ThreadExecutionContext> =>
        Promise.reject(new Error('worktree is not registered with git')),
      ensureImage: (): Promise<void> => Promise.reject(new Error('must not be called')),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      run: (): Promise<ThreadContainerRecord> => Promise.reject(new Error('must not be called')),
    })
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'work',
        model: 'claude-sonnet-4-6',
        budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
      }),
      /not registered with git/,
    )
    assert.equal(service.get(THREAD), null)
  })
})

describe('judgeRun', () => {
  it('calls a clean run finished', () => {
    assert.deepEqual(judgeRun(fakeRecord(THREAD)), { failure: null, warnings: [] })
  })

  it('warns, without failing, when the guest asked for a destination the allowlist refused', () => {
    const record = fakeRecord(THREAD)
    const verdict = judgeRun({
      ...record,
      egress: [
        { at: 1, origin: 'api.openai.com:443', event: 'connect' },
        { at: 2, origin: 'sentry.io:443', event: 'refused', detail: 'not in the allowlist' },
        { at: 3, origin: 'sentry.io:443', event: 'refused', detail: 'not in the allowlist' },
      ],
    })
    assert.equal(verdict.failure, null)
    assert.match(
      verdict.warnings.join(' '),
      /2 connections refused by the egress allowlist: sentry\.io:443/,
    )
  })

  it('warns when brokered egress saw no connection at all, and fails when there is no result either', () => {
    const record = fakeRecord(THREAD)
    const completed = judgeRun({ ...record, egress: [] })
    assert.equal(completed.failure, null)
    assert.match(completed.warnings.join(' '), /No connection reached the egress broker/)

    const noResult = judgeRun({ ...record, egress: [], result: null })
    assert.match(noResult.failure ?? '', /No connection reached the egress broker/)

    const offline = judgeRun({
      ...record,
      egress: [],
      attestation: { ...record.attestation, network: 'none', egressAllowlist: [] },
    })
    assert.deepEqual(offline, { failure: null, warnings: [] })
  })

  it('never reports success when the commits could not be fetched', () => {
    const record = fakeRecord(THREAD)
    const verdict = judgeRun({
      ...record,
      carryOut: { expected: true, ref: null, error: 'refusing to fetch into a checked-out branch' },
    })
    assert.match(verdict.failure ?? '', /could not be fetched/)
  })

  it('never reports success when the container could not be reaped', () => {
    const record = fakeRecord(THREAD)
    const failedTeardown = judgeRun({ ...record, teardown: 'failed' })
    assert.match(failedTeardown.failure ?? '', /could not be removed/)
    assert.equal(failedTeardown.warnings.length, 1)

    const hungStop = judgeRun({ ...record, cleanupError: 'the container did not exit' })
    assert.match(hungStop.failure ?? '', /did not exit/)
  })

  it('reports a leaked secret canary even on an otherwise clean run', () => {
    const verdict = judgeRun({
      ...fakeRecord(THREAD),
      secretCanary: { present: true, detail: 'canary found in out/result.json' },
    })
    assert.match(verdict.warnings.join(' '), /canary/i)
    assert.match(verdict.failure ?? '', /canary/i)
  })

  it('leads with the leaked canary even when the container also could not be reaped', () => {
    // A secret that escaped outranks a container left behind: the teardown
    // problem is still reported, but as a warning beside it, not as the
    // headline the user reads first.
    const verdict = judgeRun({
      ...fakeRecord(THREAD),
      teardown: 'failed',
      secretCanary: { present: true, detail: 'canary found in out/result.json' },
    })
    assert.match(verdict.failure ?? '', /canary/i)
    assert.match(verdict.warnings.join(' '), /could not be removed/)
  })

  it('fails when the guest reports commits but its bundle is missing', () => {
    const verdict = judgeRun({
      ...fakeRecord(THREAD),
      carryOut: { expected: false, ref: null, error: null },
    })
    assert.match(verdict.failure ?? '', /could not be fetched/)
  })

  it('rejects nonzero and unknown container exit status despite a completed result', () => {
    for (const containerExit of [1, 137, null]) {
      const verdict = judgeRun({ ...fakeRecord(THREAD), containerExit })
      assert.match(verdict.failure ?? '', /exit status/)
    }
  })

  it("carries the guest's own error through", () => {
    const record = fakeRecord(THREAD)
    assert.equal(judgeRun({ ...record, result: null }).failure, 'The guest wrote no result')
    const result = record.result
    assert.ok(result)
    assert.match(
      judgeRun({
        ...record,
        result: { ...result, stopReason: 'error', error: 'provider refused' },
      }).failure ?? '',
      /provider refused/,
    )
  })
})

describe('ContainerRunService.adopt', () => {
  it("applies a finished run's commits to the thread's checkout, from memory or from disk", async () => {
    const spy = adoptSpy()
    const loaded: string[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: spy.adopt,
      loadCarryOut: (runtimeId): { threadId: string; ref: string; base: string } | null => {
        loaded.push(runtimeId)
        return runtimeId === 'run-old'
          ? { threadId: THREAD, ref: 'refs/copse/runs/run-old', base: 'old-base' }
          : runtimeId === 'run-theirs'
            ? { threadId: 'another-thread', ref: 'refs/copse/runs/run-theirs', base: 'b' }
            : null
      },
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => Promise.resolve(fakeRecord(request.prompt)),
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Fix it',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    // The run in memory: its record names the ref and the carry-in base.
    const adoption = await service.adopt(PROJECT, THREAD, 'run-fake')
    assert.deepEqual(adoption, { applied: ['abc agent: did it'], alreadyApplied: 0 })
    assert.deepEqual(spy.calls, [[root, 'refs/copse/runs/run-fake', 'base']])
    assert.deepEqual(loaded, [], 'a run in memory is not read from disk')
    assert.ok(
      service
        .get(THREAD)
        ?.log.some((line) => line.includes('1 commit(s) from refs/copse/runs/run-fake applied')),
    )
    // A run from an earlier session: the record on disk.
    await service.adopt(PROJECT, THREAD, 'run-old')
    assert.deepEqual(spy.calls[1], [root, 'refs/copse/runs/run-old', 'old-base'])
    // Another thread's run, and a run with no record, are refused.
    await assert.rejects(service.adopt(PROJECT, THREAD, 'run-theirs'), /belongs to another thread/)
    await assert.rejects(service.adopt(PROJECT, THREAD, 'run-none'), /record is gone/)
    assert.equal(spy.calls.length, 2)
  })
})

describe('ContainerRunService continuation (A14)', () => {
  it("continues from the thread's card when the run is in neither memory nor its record on disk", async () => {
    const seen: ThreadContainerRequest[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        return Promise.resolve(fakeRecord(request.prompt))
      },
    })
    const budgets = { wallClockMs: 60_000, tokenCeiling: 10_000 }
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'Try again',
        model: 'claude-sonnet-4-6',
        budgets,
        continueFrom: 'run-swept',
      }),
      /record is gone/,
    )
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Try again',
      model: 'claude-sonnet-4-6',
      budgets,
      continueFrom: 'run-swept',
      continueContext: { prompt: 'Run the e2e tests', report: 'Nothing to change.', ref: null },
    })
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    const request = seen[0]
    assert.ok(request)
    assert.equal(request.carryInRef, undefined)
    assert.match(request.prompt, /Earlier you were asked:\nRun the e2e tests/)
    assert.match(request.prompt, /You reported:\nNothing to change\./)
    assert.match(request.prompt, /Follow-up:\nTry again$/)
  })

  it('continues a run that made no commits from a fresh snapshot, with the prompt as the continuity', async () => {
    const seen: ThreadContainerRequest[] = []
    const settled: string[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        const record = fakeRecord(request.prompt)
        return Promise.resolve({
          ...record,
          result: record.result
            ? { ...record.result, commits: [], finalText: 'Nothing to change.' }
            : null,
          carryOut: { expected: false, ref: null, error: null },
        })
      },
    })
    service.onSettled((projectId, progress) => {
      settled.push(`${projectId}:${progress.threadId}:${progress.phase}`)
    })
    const budgets = { wallClockMs: 60_000, tokenCeiling: 10_000 }
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Run the e2e tests',
      model: 'claude-sonnet-4-6',
      budgets,
    })
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    assert.deepEqual(settled, [`${PROJECT}:${THREAD}:finished`])
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Try again',
      model: 'claude-sonnet-4-6',
      budgets,
      continueFrom: 'run-fake',
    })
    await waitFor(service, THREAD, (p) => p.phase === 'finished' && p.continuedFrom === 'run-fake')
    const second = seen[1]
    assert.ok(second)
    assert.equal(
      second.carryInRef,
      undefined,
      'nothing to carry in: the checkout is snapshotted afresh',
    )
    assert.match(second.prompt, /That run made no commits, so the checkout is as it was\./)
    assert.match(second.prompt, /Earlier you were asked:\nRun the e2e tests/)
    assert.match(second.prompt, /You reported:\nNothing to change\./)
    assert.match(second.prompt, /Follow-up:\nTry again$/)
    assert.equal(settled.length, 2)
  })

  it("carries in the earlier run's ref and prefixes its exchange to the follow-up prompt", async () => {
    const seen: ThreadContainerRequest[] = []
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: (runtimeId): ReturnType<typeof loadRunForContinuation> =>
        runtimeId === 'run-old'
          ? {
              threadId: THREAD,
              ref: 'refs/copse/runs/run-old',
              prompt: 'Old task',
              finalText: 'Old report',
            }
          : runtimeId === 'run-theirs'
            ? { threadId: 'other', ref: 'refs/copse/runs/run-theirs', prompt: '', finalText: '' }
            : null,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => {
        seen.push(request)
        return Promise.resolve(fakeRecord(request.prompt))
      },
    })
    const budgets = { wallClockMs: 60_000, tokenCeiling: 10_000 }
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Fix the lint backlog',
      model: 'claude-sonnet-4-6',
      budgets,
    })
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    // From memory: the run this session made.
    const first = await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Now add tests',
      model: 'claude-sonnet-4-6',
      budgets,
      continueFrom: 'run-fake',
    })
    assert.equal(first.continuedFrom, 'run-fake')
    assert.equal(first.prompt, 'Now add tests', 'the card shows the follow-up, not the preamble')
    await waitFor(service, THREAD, (p) => p.phase === 'finished' && p.continuedFrom === 'run-fake')
    const second = seen[1]
    assert.ok(second)
    assert.equal(second.carryInRef, 'refs/copse/runs/run-fake')
    assert.match(second.prompt, /^This continues an earlier run/)
    assert.match(second.prompt, /Earlier you were asked:\nFix the lint backlog/)
    assert.match(second.prompt, /You reported:\nDone\./)
    assert.match(second.prompt, /Follow-up:\nNow add tests$/)
    assert.equal(seen[0]?.carryInRef, undefined, 'a fresh run snapshots the checkout')
    // From disk: a run an earlier session made.
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'Again',
      model: 'claude-sonnet-4-6',
      budgets,
      continueFrom: 'run-old',
    })
    await waitFor(service, THREAD, (p) => p.phase === 'finished' && p.continuedFrom === 'run-old')
    const third = seen[2]
    assert.ok(third)
    assert.equal(third.carryInRef, 'refs/copse/runs/run-old')
    assert.match(third.prompt, /Earlier you were asked:\nOld task/)
    // Another thread's run, and a run without a record, are refused before anything starts.
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'x',
        model: 'claude-sonnet-4-6',
        budgets,
        continueFrom: 'run-theirs',
      }),
      /belongs to another thread/,
    )
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'x',
        model: 'claude-sonnet-4-6',
        budgets,
        continueFrom: 'run-none',
      }),
      /record is gone/,
    )
    assert.equal(service.isActive(THREAD), false, 'a refused continuation claims no slot')
  })

  it('keeps the finished run it continues when a follow-up fails before starting', async () => {
    let engineUp = true
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => {
        if (!engineUp) throw new Error('Docker is unavailable: daemon down')
        return Promise.resolve('docker')
      },
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      run: (request): Promise<ThreadContainerRecord> => Promise.resolve(fakeRecord(request.prompt)),
    })
    const budgets = { wallClockMs: 60_000, tokenCeiling: 10_000 }
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'First task',
      model: 'claude-sonnet-4-6',
      budgets,
    })
    const finished = await waitFor(service, THREAD, (p) => p.phase === 'finished')
    engineUp = false
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'Follow-up',
        model: 'claude-sonnet-4-6',
        budgets,
        continueFrom: 'run-fake',
      }),
      /daemon down/,
    )
    assert.equal(service.isActive(THREAD), false)
    const kept = service.get(THREAD)
    assert.ok(kept)
    assert.equal(kept.phase, 'finished', 'the earlier run is still what the thread shows')
    assert.equal(kept.prompt, finished.prompt)
    assert.equal(kept.record?.runtimeId, 'run-fake')
  })
})

function waitFor(
  service: ContainerRunService,
  threadId: string,
  predicate: (progress: ContainerRunProgress) => boolean,
): Promise<ContainerRunProgress> {
  return new Promise((resolve, reject) => {
    const current = service.get(threadId)
    if (current && predicate(current)) {
      resolve(current)
      return
    }
    const timer = setTimeout(() => {
      unsubscribe()
      reject(new Error(`timed out waiting for ${threadId}`))
    }, 5_000)
    const unsubscribe = service.onChanged((progress) => {
      if (progress.threadId === threadId && predicate(progress)) {
        clearTimeout(timer)
        unsubscribe()
        resolve(progress)
      }
    })
  })
}

/** Start a hosted run on a supervised service and quit with the hand-off on. */
async function quitWithHostedRun(t: TestContext): Promise<{
  root: string
  store: FileSupervisedTaskStore
  taskId: string
  request: ContainerRunHostRequest
}> {
  const root = mkdtempSync(join(tmpdir(), 'container-supervisor-'))
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
  })
  initRepo(root)
  const store = new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: join(root, 'tasks') })
  const first = new TaskSupervisor({ store })
  let stops = 0
  let handedOver: ContainerRunHostRequest | null = null
  const quitting = new ContainerRunService({
    resolveContext: checkoutAt(root),
    ensureImage: (): Promise<void> => Promise.resolve(),
    assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
    run: (): Promise<ThreadContainerRecord> => Promise.reject(new Error('runs through its host')),
    stop: (): Promise<'removed'> => {
      stops += 1
      return Promise.resolve('removed')
    },
    sweep: noSweep,
    adopt: adoptSpy().adopt,
    loadCarryOut: noRecordOnDisk,
    loadContinuation: noContinuationOnDisk,
    continueAfterQuit: (): boolean => true,
    keysOpenOutsideApp: (): boolean => true,
    // Like the real client: the run goes on until the app lets go of it.
    runHost: (request, options): Promise<ThreadContainerRecord> => {
      handedOver = request
      options.onPhase?.('running')
      return new Promise((_resolve, reject) => {
        options.detach?.addEventListener('abort', () => {
          reject(new RunHostDetached())
        })
      })
    },
  })
  const disposeFirst = quitting.installSupervisor(first)
  let settledBeforeQuit = 0
  quitting.onSettled(() => (settledBeforeQuit += 1))
  await quitting.start(supervisedRequest())
  const running = await waitForTask(first, 'running')
  await waitFor(quitting, THREAD, (p) => p.phase === 'running')

  // Quit, in the order the app's shutdown runs it.
  await quitting.stopAll()
  await first.shutdown()
  disposeFirst()
  assert.equal(stops, 0, 'the container was left alone')
  assert.equal(settledBeforeQuit, 0, 'nothing settled a run that is still going')
  assert.equal((await store.get(PROJECT, running.taskId))?.state, 'running')
  const request = handedOver as ContainerRunHostRequest | null
  assert.ok(request)
  return { root, store, taskId: running.taskId, request }
}

describe('container task supervision', () => {
  it('persists completion and its result reference without storing the prompt or key', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'container-supervisor-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    initRepo(root)
    const store = new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: join(root, 'tasks') })
    const supervisor = new TaskSupervisor({ store })
    t.after(() => supervisor.shutdown())
    const service = supervisedService(root)
    t.after(service.installSupervisor(supervisor))
    await service.start(supervisedRequest())
    const task = await waitForTask(supervisor, 'completed')
    assert.equal(task.handler, 'container_run')
    assert.equal(task.maxAttempts, 1)
    assert.equal(task.reapproveOnWake, true)
    assert.equal(task.resultRef?.ref, task.processHandleId)
    assert.deepEqual((await store.loadAll()).tasks, [task])
    assert.equal(JSON.stringify(task).includes('private prompt'), false)
    assert.equal(JSON.stringify(task).includes('sk-ant-test'), false)
  })

  it('lets a host run carry on through quit, and settles it from the next launch', async (t) => {
    const { root, store, taskId, request } = await quitWithHostedRun(t)
    const running = { taskId }
    // The next launch finds the host still running and follows it to the end.
    const second = new TaskSupervisor({ store })
    t.after(() => second.shutdown())
    const host: ListedRunHost = {
      pid: 4242,
      socket: '/unused.sock',
      runtimeId: request.runtimeId,
      projectId: PROJECT,
      display: request.display,
      state: 'live',
    }
    let forgot: (runtimeId: string) => void = () => undefined
    const forgotten = new Promise<string>((resolve) => {
      forgot = resolve
    })
    const relaunched = new ContainerRunService({
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      run: (): Promise<ThreadContainerRecord> => Promise.reject(new Error('not started here')),
      stop: (): Promise<'removed'> => Promise.resolve('removed'),
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      listHosts: (): Promise<ListedRunHost[]> => Promise.resolve([host]),
      forgetHost: (gone): Promise<void> => {
        forgot(gone.runtimeId)
        return Promise.resolve()
      },
      followHost: (followed, options): Promise<ThreadContainerRecord> => {
        assert.equal(followed.runtimeId, request.runtimeId)
        options.onPhase?.('collecting')
        return Promise.resolve(fakeRecord(THREAD))
      },
    })
    t.after(relaunched.installSupervisor(second))
    const settled: ContainerRunProgress[] = []
    const heard = new Promise<void>((resolve) => {
      relaunched.onSettled((_projectId, progress) => {
        settled.push(progress)
        resolve()
      })
    })
    await second.start()
    assert.equal(
      second.get(PROJECT, running.taskId)?.state,
      'running',
      'a live host keeps its task',
    )
    assert.deepEqual(await relaunched.reattach(), [THREAD])
    const completed = await waitForTask(second, 'completed')
    assert.equal(completed.taskId, running.taskId)
    const finished = await waitFor(relaunched, THREAD, (p) => p.phase === 'finished')
    assert.equal(finished.prompt, 'private prompt')
    assert.equal(finished.runtimeId, request.runtimeId)
    // Listeners hear the run once its task is saved.
    await heard
    assert.equal(settled.length, 1)
    assert.equal(await forgotten, request.runtimeId, 'a settled run forgets its host file')
  })

  for (const ending of ['ended', 'lost'] as const) {
    it(`settles a run whose host ${ending === 'ended' ? 'finished' : 'was killed'} while Copse was closed`, async (t) => {
      const { root, store, taskId, request } = await quitWithHostedRun(t)
      const second = new TaskSupervisor({ store })
      t.after(() => second.shutdown())
      const host: ListedRunHost = {
        pid: 4242,
        socket: '/unused.sock',
        runtimeId: request.runtimeId,
        projectId: PROJECT,
        display: request.display,
        state: ending,
        ...(ending === 'ended'
          ? { ended: { t: 'done' as const, record: fakeRecord(THREAD) } }
          : {}),
      }
      const released: string[] = []
      let forgot: (runtimeId: string) => void = () => undefined
      const forgotten = new Promise<string>((resolve) => {
        forgot = resolve
      })
      const relaunched = new ContainerRunService({
        resolveContext: checkoutAt(root),
        ensureImage: (): Promise<void> => Promise.resolve(),
        assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
        run: (): Promise<ThreadContainerRecord> => Promise.reject(new Error('not started here')),
        stop: (): Promise<'removed'> => Promise.resolve('removed'),
        releaseLost: (runtimeId): Promise<'removed'> => {
          released.push(runtimeId)
          return Promise.resolve('removed')
        },
        sweep: noSweep,
        adopt: adoptSpy().adopt,
        loadCarryOut: noRecordOnDisk,
        loadContinuation: noContinuationOnDisk,
        listHosts: (): Promise<ListedRunHost[]> => Promise.resolve([host]),
        forgetHost: (gone): Promise<void> => {
          forgot(gone.runtimeId)
          return Promise.resolve()
        },
        followHost: (): Promise<ThreadContainerRecord> =>
          Promise.reject(new Error('nothing to follow')),
      })
      t.after(relaunched.installSupervisor(second))
      let heard = 0
      relaunched.onSettled(() => (heard += 1))
      await second.start()
      assert.equal(second.get(PROJECT, taskId)?.state, 'running', 'the host file keeps its task')
      assert.deepEqual(await relaunched.reattach(), [THREAD])
      const settled = await waitForTask(second, ending === 'ended' ? 'completed' : 'failed')
      assert.equal(settled.taskId, taskId)
      const progress = await waitFor(relaunched, THREAD, (p) =>
        ending === 'ended' ? p.phase === 'finished' : p.phase === 'failed',
      )
      assert.equal(progress.runtimeId, request.runtimeId)
      assert.equal(await forgotten, request.runtimeId)
      assert.equal(heard, 1, 'the thread hears how the run ended')
      assert.deepEqual(released, ending === 'lost' ? [request.runtimeId] : [])
    })
  }

  it('stops hosted runs on a quit that may not let them go', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'container-supervisor-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    initRepo(root)
    let stops = 0
    const service = new ContainerRunService({
      resolveContext: checkoutAt(root),
      ensureImage: (): Promise<void> => Promise.resolve(),
      assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
      run: (): Promise<ThreadContainerRecord> => Promise.reject(new Error('runs through its host')),
      stop: (): Promise<'removed'> => {
        stops += 1
        return Promise.resolve('removed')
      },
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      continueAfterQuit: (): boolean => true,
      keysOpenOutsideApp: (): boolean => true,
      runHost: (_request, options): Promise<ThreadContainerRecord> => {
        options.onPhase?.('running')
        return new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => {
            reject(new Error('stopped'))
          })
          options.detach?.addEventListener('abort', () => {
            reject(new RunHostDetached())
          })
        })
      },
    })
    await service.start(supervisedRequest())
    await waitFor(service, THREAD, (p) => p.phase === 'running')
    // A signal, a fault or an update install: the app passes false.
    await service.stopAll(false)
    const stopped = await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.equal(stopped.stoppedByUser, true)
    assert.equal(stops, 1)
  })

  it('does not clear a newer run stop controller while saving the previous outcome', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'container-supervisor-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    initRepo(root)
    let releaseSave = (): void => {}
    const saving = new Promise<void>((resolve) => {
      releaseSave = resolve
    })
    let releaseImage = (): void => {}
    const image = new Promise<void>((resolve) => {
      releaseImage = resolve
    })
    t.after(() => {
      releaseSave()
      releaseImage()
    })
    const store = new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: join(root, 'tasks') })
    const save = store.saveTransition.bind(store)
    store.saveTransition = async (task, audit): Promise<void> => {
      if (task.state === 'completed') await saving
      await save(task, audit)
    }
    const supervisor = new TaskSupervisor({ store })
    t.after(() => supervisor.shutdown())
    let builds = 0,
      runs = 0
    const service = supervisedService(
      root,
      () => {
        builds += 1
        return builds === 1 ? Promise.resolve() : image
      },
      () => {
        runs += 1
        return Promise.resolve(fakeRecord(THREAD))
      },
    )
    t.after(service.installSupervisor(supervisor))
    await service.start(supervisedRequest())
    await waitFor(service, THREAD, (p) => p.phase === 'finished')
    await service.start(supervisedRequest())
    await waitFor(service, THREAD, (p) => p.phase === 'building-image')
    releaseSave()
    await waitForTask(supervisor, 'completed')
    // Allow the old drive's finally block to finish after its durable transition.
    await new Promise((resolve) => setImmediate(resolve))
    await service.stop(THREAD)
    releaseImage()
    await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.equal(runs, 1, 'the second run must remain cancelled before Docker starts')
  })

  it('records image preparation failure on the same durable task', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'container-supervisor-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    initRepo(root)
    const supervisor = new TaskSupervisor({
      store: new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: join(root, 'tasks') }),
    })
    t.after(() => supervisor.shutdown())
    const service = supervisedService(root, async () => {
      throw new Error('image unavailable')
    })
    t.after(service.installSupervisor(supervisor))
    await service.start(supervisedRequest())
    const task = await waitForTask(supervisor, 'failed')
    assert.equal(task.lastError, 'image unavailable')
  })

  it('a supervisor cancellation during preparation prevents Docker execution', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'container-supervisor-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    initRepo(root)
    let release = (): void => {}
    const preparing = new Promise<void>((resolve) => {
      release = resolve
    })
    t.after(release)
    const supervisor = new TaskSupervisor({
      store: new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: join(root, 'tasks') }),
    })
    t.after(() => supervisor.shutdown())
    const service = supervisedService(
      root,
      () => preparing,
      () => {
        throw new Error('must not start Docker')
      },
    )
    t.after(service.installSupervisor(supervisor))
    await service.start(supervisedRequest())
    const task = await waitForTask(supervisor, 'running')
    await supervisor.cancel(task.projectId, task.taskId)
    release()
    const result = await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.match(result.error ?? '', /Stopped by you/)
    assert.equal(supervisor.get(task.projectId, task.taskId)?.state, 'cancelled')
  })

  it('stops all live runs through the installed supervisor', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'container-supervisor-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    initRepo(root)
    let release = (): void => {}
    const preparing = new Promise<void>((resolve) => {
      release = resolve
    })
    t.after(release)
    const supervisor = new TaskSupervisor({
      store: new FileSupervisedTaskStore({ COPSE_WORKSPACE_DIR: join(root, 'tasks') }),
    })
    t.after(() => supervisor.shutdown())
    const service = supervisedService(root, () => preparing)
    t.after(service.installSupervisor(supervisor))
    await service.start(supervisedRequest())
    await waitForTask(supervisor, 'running')
    await service.stopAll()
    release()
    await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.equal(supervisor.list()[0]?.state, 'cancelled')
  })

  it('reconciles a lost runtime as failed on restart without replaying it', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'container-supervisor-'))
    t.after(() => {
      rmSync(root, { recursive: true, force: true })
    })
    initRepo(root)
    let release = (): void => {}
    const preparing = new Promise<void>((resolve) => {
      release = resolve
    })
    t.after(release)
    const env = { COPSE_WORKSPACE_DIR: join(root, 'tasks') }
    const supervisor = new TaskSupervisor({ store: new FileSupervisedTaskStore(env) })
    t.after(() => supervisor.shutdown())
    const service = supervisedService(root, () => preparing)
    t.after(service.installSupervisor(supervisor))
    await service.start(supervisedRequest())
    const task = await waitForTask(supervisor, 'running')
    const restarted = new TaskSupervisor({ store: new FileSupervisedTaskStore(env) })
    t.after(() => restarted.shutdown())
    await restarted.start()
    const restored = restarted.get(task.projectId, task.taskId)
    assert.equal(restored?.state, 'failed')
    assert.match(restored.lastError ?? '', /process handle lost/)
    await service.stopAll()
    release()
    await waitFor(service, THREAD, (p) => p.phase === 'failed')
  })

  it('refuses to start when the Docker daemon is down, before building an image', async () => {
    let images = 0
    let runs = 0
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      assertEngine: (): Promise<ThreadContainerEngine> => {
        throw new Error(
          'Unattended container runs need a running Docker daemon before the worker image is built. Docker is unavailable: dial unix docker.sock: connect: no such file or directory. Start Docker Desktop (or point DOCKER_HOST / the active docker context at a live engine) and retry.',
        )
      },
      ensureImage: async (): Promise<void> => {
        images += 1
      },
      run: async (): Promise<ThreadContainerRecord> => {
        runs += 1
        return fakeRecord(THREAD)
      },
      stop: async () => 'already-gone' as const,
    })
    await assert.rejects(
      service.start({
        projectId: PROJECT,
        threadId: THREAD,
        prompt: 'should not reach docker',
        model: 'claude-sonnet-4-6',
        budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
      }),
      /need a running Docker daemon before the worker image is built/,
    )
    assert.equal(images, 0)
    assert.equal(runs, 0)
    assert.equal(service.get(THREAD), null)
  })

  it('resolves the engine once and hands that engine to the image, the run and its stop', async () => {
    let resolved = 0
    const images: ThreadContainerEngine[] = []
    const runs: Array<ThreadContainerEngine | undefined> = []
    const stops: Array<[string, ThreadContainerEngine | undefined]> = []
    const pending: { release?: () => void } = {}
    const service = new ContainerRunService({
      sweep: noSweep,
      adopt: adoptSpy().adopt,
      loadCarryOut: noRecordOnDisk,
      loadContinuation: noContinuationOnDisk,
      resolveContext: checkoutAt(root),
      assertEngine: (): Promise<ThreadContainerEngine> => {
        resolved += 1
        return Promise.resolve('apple')
      },
      ensureImage: (engine): Promise<void> => {
        images.push(engine)
        return Promise.resolve()
      },
      run: (request, options): Promise<ThreadContainerRecord> =>
        new Promise((resolve) => {
          runs.push(request.engine)
          options?.onPhase?.('running')
          pending.release = (): void => {
            resolve({ ...fakeRecord(request.prompt), result: null, teardown: 'already-gone' })
          }
        }),
      stop: (runtimeId, engine): Promise<'removed'> => {
        stops.push([runtimeId, engine])
        pending.release?.()
        return Promise.resolve('removed')
      },
    })
    await service.start({
      projectId: PROJECT,
      threadId: THREAD,
      prompt: 'apple silicon, no docker',
      model: 'claude-sonnet-4-6',
      budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
    })
    const running = await waitFor(service, THREAD, (p) => p.phase === 'running')
    await service.stop(THREAD)
    await waitFor(service, THREAD, (p) => p.phase === 'failed')
    assert.equal(resolved, 1)
    assert.deepEqual(images, ['apple'])
    assert.deepEqual(runs, ['apple'])
    assert.deepEqual(stops, [[running.runtimeId, 'apple']])
  })
})

function supervisedService(
  root: string,
  ensureImage: () => Promise<void> = () => Promise.resolve(),
  run: () => Promise<ThreadContainerRecord> = () => Promise.resolve(fakeRecord(THREAD)),
): ContainerRunService {
  return new ContainerRunService({
    resolveContext: checkoutAt(root),
    ensureImage,
    assertEngine: (): Promise<ThreadContainerEngine> => Promise.resolve('docker'),
    run,
    stop: () => Promise.resolve('removed'),
    sweep: () => Promise.resolve({ removed: [], failed: [], skipped: [] }),
    adopt: () => Promise.resolve({ applied: [], alreadyApplied: 0 }),
    loadCarryOut: () => null,
    loadContinuation: () => null,
  })
}

function supervisedRequest(): ContainerRunRequest {
  return {
    projectId: PROJECT,
    threadId: THREAD,
    prompt: 'private prompt',
    model: 'claude-sonnet-4-6',
    budgets: { wallClockMs: 60_000, tokenCeiling: 10_000 },
  }
}

async function waitForTask(supervisor: TaskSupervisor, state: string): Promise<SupervisedTaskMeta> {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const task = supervisor.list().find((candidate) => candidate.state === state)
    if (task) return task
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`No supervised task reached ${state}`)
}
