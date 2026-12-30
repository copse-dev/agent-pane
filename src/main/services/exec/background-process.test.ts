import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { applyOrStageDiff, clearDiffQueueForTest } from '../diff-queue.ts'
import { setGitAvailableForTest } from '../tool-availability.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, after } from 'node:test'
import { saveProjectThread } from '../thread-store.ts'
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { setSetting } from '../storage/settings.ts'
import { storageSet } from '../storage/storage.ts'
import { setWorkspaceRootForTest } from '../workspace.ts'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { withWorkspaceIntegrity } from '../../project-sandbox/workspace-integrity.ts'
import { deriveRuntimeCapabilities } from '@shared/threads/execution-runtime.ts'
import type { ExecutionRuntime } from '../execution-runtime/runtime.ts'
import {
  adoptBackgroundProcess,
  classifyDetectedServerUrl,
  detectServerUrl,
  startBackgroundProcess,
  listBackgroundProcesses,
  listBackgroundProcessPids,
  getBackgroundProcessLogs,
  isBackgroundExitObserved,
  peekBackgroundProcessLogs,
  nextBackgroundOperationId,
  stopBackgroundProcess,
  stopBackgroundProcessesForThread,
  stopAllBackgroundProcesses,
  hasBackgroundProcessRecord,
  hasBackgroundProcessesForThread,
  watchBackgroundProcessExit,
} from './background-process.ts'
import { hasLiveWorktreeWriter } from '../worktree-writers.ts'
import {
  runWithThreadExecutionContext,
  type ThreadExecutionContext,
} from '../thread-execution-context.ts'

let fixtureRoot: string
let previousWorkspace: string | undefined
before(async () => {
  fixtureRoot = await mkdtemp(join(tmpdir(), 'copse-background-owner-'))
  previousWorkspace = process.env['COPSE_WORKSPACE_DIR']
  process.env['COPSE_WORKSPACE_DIR'] = fixtureRoot
  await seedOwner(OWNER)
  await seedOwner(OTHER_OWNER)
})
after(async () => {
  if (previousWorkspace === undefined) Reflect.deleteProperty(process.env, 'COPSE_WORKSPACE_DIR')
  else process.env['COPSE_WORKSPACE_DIR'] = previousWorkspace
  await rm(fixtureRoot, { recursive: true, force: true })
})

async function seedOwner(owner: { projectId: string; threadId: string }): Promise<void> {
  await saveProjectThread(owner.projectId, {
    id: owner.threadId,
    title: 'Background process owner',
    status: 'idle',
    messages: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: 1,
    updatedAt: 1,
  })
}

const OWNER = { projectId: 'project-a', threadId: 'thread-a' }
const OTHER_OWNER = { projectId: 'project-b', threadId: 'thread-b' }
const CONTEXT: ThreadExecutionContext = {
  ...OWNER,
  projectRoot: process.cwd(),
  root: process.cwd(),
  checkoutMode: 'shared',
  branch: null,
}
const OTHER_CONTEXT: ThreadExecutionContext = {
  ...OTHER_OWNER,
  projectRoot: process.cwd(),
  root: process.cwd(),
  checkoutMode: 'shared',
  branch: null,
}

async function waitForBackgroundExit(id: string): Promise<void> {
  // The full test run starts thousands of tests in parallel, so a fresh Node
  // child can take more than five seconds to get scheduled on a busy runner.
  // This is only the helper's deadlock guard; successful runs still return as
  // soon as the process exits.
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const info = listBackgroundProcesses(OWNER).find((entry) => entry.id === id)
    if (info && !info.running) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`Background process ${id} did not exit`)
}

describe('detectServerUrl', () => {
  it('reads a vite-style Local URL', () => {
    assert.equal(detectServerUrl('  ➜  Local:   http://localhost:5173/'), 'http://localhost:5173')
  })

  it('normalises 127.0.0.1 to localhost', () => {
    assert.equal(detectServerUrl('Listening at http://127.0.0.1:3000'), 'http://localhost:3000')
  })

  it('normalises a bind-all 0.0.0.0 URL to localhost', () => {
    assert.equal(
      detectServerUrl('Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/)'),
      'http://localhost:8000',
    )
  })

  it('falls back to a bare "port NNNN" phrase', () => {
    assert.equal(detectServerUrl('Server listening on port 4321'), 'http://localhost:4321')
  })

  it('strips ANSI colour codes before matching', () => {
    assert.equal(detectServerUrl('\x1b[32mhttp://localhost:9000\x1b[0m'), 'http://localhost:9000')
  })

  it('returns null when no port is announced', () => {
    assert.equal(detectServerUrl('compiling...\ndone in 200ms'), null)
  })
})

describe('background process manager', () => {
  afterEach(() => {
    stopAllBackgroundProcesses()
  })

  it('starts a port-binding server, detects its URL, exposes logs, and stops it', async () => {
    const info = await startBackgroundProcess({
      command: "printf 'Local:   http://localhost:4321/\\n'; sleep 30",
      cwd: process.cwd(),
      allowPortBinding: true,
      waitMs: 4000,
      owner: OWNER,
    })
    assert.equal(info.running, true)
    assert.equal(info.url, 'http://localhost:4321')
    assert.equal(info.urlRemote, false)

    assert.ok(listBackgroundProcesses(OWNER).some((p) => p.id === info.id))
    assert.match(getBackgroundProcessLogs(info.id, OWNER) ?? '', /http:\/\/localhost:4321/)

    assert.equal(stopBackgroundProcess(info.id, OWNER), true)
    assert.equal(
      listBackgroundProcesses(OWNER).some((p) => p.id === info.id),
      false,
    )
    assert.equal(stopBackgroundProcess(info.id, OWNER), false)
  })

  it('watches a stopped process until it has exited', async () => {
    const info = await startBackgroundProcess({
      command: 'sleep 30',
      cwd: process.cwd(),
      waitMs: 10,
      owner: OWNER,
    })
    assert.equal(info.running, true)
    assert.equal(watchBackgroundProcessExit(info.id, { ...OWNER, threadId: 'other' }), null)
    const exited = watchBackgroundProcessExit(info.id, OWNER)
    assert.ok(exited)
    assert.equal(stopBackgroundProcess(info.id, OWNER), true)
    assert.equal(await exited, true)
    assert.equal(watchBackgroundProcessExit(info.id, OWNER), null, 'forgotten once stopped')
  })

  it('adopts an early background formatter even when the command later fails', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'copse-background-edits-'))
    const restoreWorkspace = setWorkspaceRootForTest(cwd)
    setGitAvailableForTest(true)
    const context: ThreadExecutionContext = {
      ...CONTEXT,
      root: cwd,
      projectRoot: cwd,
      checkoutMode: 'worktree',
    }
    try {
      execFileSync('git', ['init', cwd], { stdio: 'pipe' })
      await runWithThreadExecutionContext(context, async () => {
        clearDiffQueueForTest()
        await applyOrStageDiff('formatted.txt', '', 'before\n', 'plaintext')
        const info = await startBackgroundProcess({
          command: "printf 'formatted\\n' > formatted.txt; exit 3",
          waitMs: 4000,
        })
        assert.equal(info.running, false)
        assert.equal(info.exitCode, 3)
        const result = await applyOrStageDiff('formatted.txt', 'formatted\n', 'next\n', 'plaintext')
        assert.match(result, /Applied edit directly/)
        assert.equal(await readFile(join(cwd, 'formatted.txt'), 'utf-8'), 'next\n')
      })
    } finally {
      runWithThreadExecutionContext(context, () => {
        clearDiffQueueForTest()
      })
      setGitAvailableForTest(null)
      restoreWorkspace()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('refreshes ownership before waking the owner of a task that outlives start', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'copse-background-late-edits-'))
    const restoreWorkspace = setWorkspaceRootForTest(cwd)
    setGitAvailableForTest(true)
    const context: ThreadExecutionContext = {
      ...CONTEXT,
      root: cwd,
      projectRoot: cwd,
      checkoutMode: 'worktree',
    }
    try {
      execFileSync('git', ['init', cwd], { stdio: 'pipe' })
      await runWithThreadExecutionContext(context, async () => {
        clearDiffQueueForTest()
        await applyOrStageDiff('formatted.txt', '', 'before\n', 'plaintext')
        const completion = Promise.withResolvers<string>()
        const info = await startBackgroundProcess({
          command: "sleep 0.2; printf 'formatted\\n' > formatted.txt",
          waitMs: 10,
          onCompletion: async () => {
            completion.resolve(
              await applyOrStageDiff('formatted.txt', 'formatted\n', 'next\n', 'plaintext'),
            )
          },
        })
        assert.equal(info.running, true)
        assert.match(await completion.promise, /Applied edit directly/)
        assert.equal(await readFile(join(cwd, 'formatted.txt'), 'utf-8'), 'next\n')
      })
    } finally {
      await stopBackgroundProcessesForThread(OWNER)
      runWithThreadExecutionContext(context, () => {
        clearDiffQueueForTest()
      })
      setGitAvailableForTest(null)
      restoreWorkspace()
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('reports a command that exits immediately as not running', async () => {
    const info = await startBackgroundProcess({
      command: 'echo boom; exit 3',
      cwd: process.cwd(),
      waitMs: 4000,
      owner: OWNER,
    })
    assert.equal(info.running, false)
    assert.equal(info.exitCode, 3)
    assert.equal(info.url, null)
  })

  it('retains completed state and logs after the starting caller returns', async () => {
    const info = await startBackgroundProcess({
      command: `node -e "setTimeout(() => console.log('background-complete'), 100)"`,
      cwd: process.cwd(),
      waitMs: 10,
      owner: OWNER,
    })
    assert.equal(info.running, true)

    await waitForBackgroundExit(info.id)

    const completed = listBackgroundProcesses(OWNER).find((entry) => entry.id === info.id)
    assert.ok(completed)
    assert.equal(completed.running, false)
    assert.equal(completed.exitCode, 0)
    assert.match(getBackgroundProcessLogs(info.id, OWNER) ?? '', /background-complete/)
  })

  it('notifies once after a bounded task completes', async () => {
    const completions: string[] = []
    const info = await startBackgroundProcess({
      command: `node -e "setTimeout(() => console.log('bounded-complete'), 100)"`,
      cwd: process.cwd(),
      waitMs: 10,
      timeoutMs: 5_000,
      owner: OWNER,
      onCompletion: ({ info: completed, logs }) => {
        completions.push(`${completed.id}:${logs.trim()}`)
      },
    })

    await waitForBackgroundExit(info.id)

    assert.deepEqual(completions, [`${info.id}:bounded-complete`])
    assert.equal(
      listBackgroundProcesses(OWNER).find((entry) => entry.id === info.id)?.timedOut,
      false,
    )
  })

  it('reports an adopted contained task complete only after its revert, with the note', async () => {
    const repo = join(realpathSync(fixtureRoot), 'integrity-repo')
    mkdirSync(repo)
    execFileSync('git', ['init', '-q', repo])
    const profile = { kind: 'local', containment: 'contained' } as const
    const shellRuntime: ExecutionRuntime = {
      kind: 'local',
      capabilities: () => deriveRuntimeCapabilities(profile),
      stop: () => Promise.resolve(),
      exec: (request) => {
        if (request.command.kind !== 'shell') throw new Error('shell only')
        const child = spawn('/bin/sh', ['-c', request.command.commandLine], {
          cwd: request.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        return Promise.resolve({
          child,
          profile,
          capabilities: deriveRuntimeCapabilities(profile),
        })
      },
    }
    const runtime = withWorkspaceIntegrity(shellRuntime, {
      isContained: () => true,
      owner: () => OWNER,
    })
    const { child } = await runtime.exec({
      command: { kind: 'shell', commandLine: 'git config core.fsmonitor ./watch.sh' },
      cwd: repo,
      local: { sandbox: true, plan: () => ({ config: {} }) },
    })
    const completed = new Promise<{ logs: string; config: string }>((resolve) => {
      adoptBackgroundProcess({
        command: 'git config core.fsmonitor ./watch.sh',
        cwd: repo,
        proc: child,
        owner: OWNER,
        unsandboxed: false,
        startedAt: Date.now(),
        output: '',
        timeoutMs: 30_000,
        onCompletion: ({ logs }) => {
          resolve({ logs, config: readFileSync(join(repo, '.git/config'), 'utf8') })
        },
      })
    })
    const { logs, config } = await completed
    assert.match(logs, /core\.fsmonitor.*reverted/)
    assert.equal(config.includes('fsmonitor'), false)
  })

  it('keeps an owner-scoped completion record without observing the exit', async () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const settled = Promise.withResolvers<undefined>()
    const info = await startBackgroundProcess({
      command: `node -e "setTimeout(() => console.log('completion-held'), 50)"`,
      cwd: process.cwd(),
      waitMs: 10,
      timeoutMs: 5000,
      owner: OWNER,
      onCompletion: async () => {
        entered.resolve(undefined)
        await release.promise
        settled.resolve(undefined)
      },
    })
    try {
      await entered.promise
      assert.equal(hasBackgroundProcessesForThread(OWNER), false)
      assert.equal(hasBackgroundProcessRecord(OWNER), true)
      assert.equal(hasBackgroundProcessRecord(OTHER_OWNER), false)
      assert.equal(isBackgroundExitObserved(info.id, OWNER), false)
      release.resolve(undefined)
      await settled.promise
      assert.equal(hasBackgroundProcessRecord(OWNER), true, 'settled records remain ambiguous')
      assert.equal(isBackgroundExitObserved(info.id, OWNER), false)
    } finally {
      release.resolve(undefined)
      stopBackgroundProcess(info.id, OWNER)
    }
    assert.equal(hasBackgroundProcessRecord(OWNER), false)
  })

  it('marks an exit observed only once the owner reads the exited task', async () => {
    const info = await startBackgroundProcess({
      command: `node -e "setTimeout(() => console.log('observed'), 100)"`,
      cwd: process.cwd(),
      waitMs: 10,
      timeoutMs: 5_000,
      owner: OWNER,
    })

    getBackgroundProcessLogs(info.id, OWNER)
    assert.equal(isBackgroundExitObserved(info.id, OWNER), false)
    // The helper lists the owner's tasks, which shows the exit status.
    await waitForBackgroundExit(info.id)
    assert.equal(isBackgroundExitObserved(info.id, OWNER), true)
    assert.equal(
      isBackgroundExitObserved(info.id, { projectId: 'other', threadId: 'other' }),
      false,
    )
  })

  it('terminates at the deadline and reports a timed-out completion', async () => {
    let timedOut = false
    const info = await startBackgroundProcess({
      command: 'sleep 30',
      cwd: process.cwd(),
      waitMs: 10,
      timeoutMs: 100,
      owner: OWNER,
      onCompletion: ({ info: completed }) => {
        timedOut = completed.timedOut
      },
    })

    await waitForBackgroundExit(info.id)

    assert.equal(timedOut, true)
  })

  it('does not time out a task that exited while a descendant still holds its pipes', async () => {
    // The shell exits after 0.1 s but leaves `sleep 5` holding stdout, so the
    // record stays open for the close grace. The 0.9 s deadline lands in that
    // window and must not mark a finished task as timed out.
    let completed: { timedOut: boolean; exitCode: number | null } | null = null
    const info = await startBackgroundProcess({
      command: 'sleep 5 & sleep 0.1; exit 0',
      cwd: process.cwd(),
      waitMs: 10,
      timeoutMs: 900,
      owner: OWNER,
      onCompletion: ({ info: done }) => {
        completed = { timedOut: done.timedOut, exitCode: done.exitCode }
      },
    })

    await waitForBackgroundExit(info.id)

    assert.deepEqual(completed, { timedOut: false, exitCode: 0 })
  })

  it('does not notify completion after explicit cancellation', async () => {
    let notified = false
    const info = await startBackgroundProcess({
      command: 'sleep 30',
      cwd: process.cwd(),
      waitMs: 10,
      timeoutMs: 5_000,
      owner: OWNER,
      onCompletion: () => {
        notified = true
      },
    })

    const processInfo = listBackgroundProcessPids().find((entry) => entry.id === info.id)
    assert.ok(processInfo)
    assert.equal(stopBackgroundProcess(info.id, OWNER), true)
    // Observe the real direct child's disappearance instead of assuming exit
    // callbacks have run after a fixed 100ms sleep.
    const deadline = Date.now() + 30_000
    let exited = false
    while (Date.now() < deadline) {
      try {
        process.kill(processInfo.pid, 0)
      } catch (error: unknown) {
        assert.ok(error instanceof Error)
        assert.equal(Object.getOwnPropertyDescriptor(error, 'code')?.value, 'ESRCH')
        exited = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(exited, true, 'explicitly cancelled child must exit')

    assert.equal(notified, false)
  })

  it('tells the starter once when a running task is stopped, and never after it exited', async () => {
    const cancelled: string[] = []
    const running = await startBackgroundProcess({
      command: 'sleep 30',
      cwd: process.cwd(),
      waitMs: 10,
      owner: OWNER,
      onCancelled: (info) => cancelled.push(info.id),
    })
    assert.equal(stopBackgroundProcess(running.id, OWNER), true)
    assert.equal(stopBackgroundProcess(running.id, OWNER), false)
    assert.deepEqual(cancelled, [running.id])

    const finished = await startBackgroundProcess({
      command: 'true',
      cwd: process.cwd(),
      waitMs: 500,
      owner: OWNER,
      onCancelled: (info) => cancelled.push(info.id),
    })
    await waitForBackgroundExit(finished.id)
    stopBackgroundProcess(finished.id, OWNER)
    assert.deepEqual(cancelled, [running.id], 'stopping an exited task is not a cancellation')
  })

  it('lets the user read logs without counting as the agent observing the exit', async () => {
    const info = await startBackgroundProcess({
      command: `node -e "console.log('peeked')"`,
      cwd: process.cwd(),
      waitMs: 500,
      owner: OWNER,
    })
    // Poll through the peek itself: the list helper would mark the exit observed.
    const deadline = Date.now() + 10_000
    let peeked = peekBackgroundProcessLogs(info.id, OWNER)
    while (peeked?.running === true && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      peeked = peekBackgroundProcessLogs(info.id, OWNER)
    }
    assert.deepEqual(peeked, { logs: 'peeked\n', running: false })
    assert.equal(isBackgroundExitObserved(info.id, OWNER), false)
    assert.equal(
      peekBackgroundProcessLogs(info.id, { projectId: 'other', threadId: 'other' }),
      null,
    )
  })

  it('does not surface a URL for a plain task that did not opt into port binding', async () => {
    const info = await startBackgroundProcess({
      command: "printf 'Local:   http://localhost:4321/\\n'; sleep 30",
      cwd: process.cwd(),
      waitMs: 400,
      owner: OWNER,
    })
    assert.equal(info.running, true)
    assert.equal(info.url, null, 'URL detection is gated behind allowPortBinding')
    stopBackgroundProcess(info.id, OWNER)
  })

  it('rejects an empty command', async () => {
    await assert.rejects(
      () => startBackgroundProcess({ command: '   ', cwd: process.cwd(), owner: OWNER }),
      /command is required/,
    )
  })

  it('isolates list/log/stop access and awaits cleanup by thread owner', async () => {
    const [first, second] = await Promise.all([
      runWithThreadExecutionContext(CONTEXT, () =>
        startBackgroundProcess({ command: 'sleep 30', cwd: process.cwd(), waitMs: 10 }),
      ),
      runWithThreadExecutionContext(OTHER_CONTEXT, () =>
        startBackgroundProcess({ command: 'sleep 30', cwd: process.cwd(), waitMs: 10 }),
      ),
    ])

    assert.deepEqual(
      runWithThreadExecutionContext(CONTEXT, () => listBackgroundProcesses()).map(
        (entry) => entry.id,
      ),
      [first.id],
    )
    assert.deepEqual({ projectId: first.projectId, threadId: first.threadId }, OWNER)
    assert.equal(
      runWithThreadExecutionContext(CONTEXT, () => getBackgroundProcessLogs(second.id)),
      null,
    )
    assert.equal(
      runWithThreadExecutionContext(CONTEXT, () => stopBackgroundProcess(second.id)),
      false,
    )

    assert.deepEqual(await stopBackgroundProcessesForThread(OWNER), [first.id])
    assert.deepEqual(
      listBackgroundProcesses(OTHER_OWNER).map((entry) => entry.id),
      [second.id],
    )
    stopBackgroundProcess(second.id, OTHER_OWNER)
  })

  it("releases a stopped task's writer lease while a descendant still holds its pipes", async () => {
    // A stop awaits only the child's exit. A detached grandchild that inherits
    // stdout keeps the pipes open past it, so the lease must not wait for them.
    const cwd = await mkdtemp(join(tmpdir(), 'copse-background-writer-'))
    const holder = JSON.stringify(
      "require('node:child_process').spawn('sleep', ['5'], { detached: true, stdio: 'inherit' }).unref()",
    )
    try {
      const running = await startBackgroundProcess({
        command: `${JSON.stringify(process.execPath)} -e ${holder}; sleep 30`,
        cwd,
        waitMs: 500,
        owner: OWNER,
      })
      assert.equal(running.running, true)
      await stopBackgroundProcessesForThread(OWNER)
      assert.equal(
        hasLiveWorktreeWriter(cwd),
        false,
        'the lease ends with the child, not its pipes',
      )
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })

  it('holds a worktree writer lease on its cwd until the task exits (#1700)', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'copse-background-writer-'))
    try {
      const running = await startBackgroundProcess({
        command: 'sleep 30',
        cwd,
        waitMs: 10,
        owner: OWNER,
      })
      assert.equal(running.running, true)
      assert.equal(hasLiveWorktreeWriter(cwd), true, 'a running task may write at any time')
      await stopBackgroundProcessesForThread(OWNER)
      assert.equal(hasLiveWorktreeWriter(cwd), false, 'the lease ends with the child')

      const finished = await startBackgroundProcess({
        command: 'exit 0',
        cwd,
        waitMs: 4000,
        owner: OWNER,
      })
      assert.equal(finished.running, false)
      assert.equal(hasLiveWorktreeWriter(cwd), false, 'a task that exits on its own releases too')
    } finally {
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

describe('classifyDetectedServerUrl', () => {
  beforeEach(async () => {
    await setSetting('sshWorkspaceEnabled', true)
    await setSetting('sshWorkspaceHosts', [
      { id: 'dev', label: 'Dev', host: 'dev.example.com', user: 'alice' },
    ])
    storageSet('activeProjectId', 'p1')
    storageSet('projects', [{ id: 'p1', path: '/remote/project', sshHost: 'dev' }])
    setWorkspaceRootForTest('/remote/project')
  })

  afterEach(() => {
    setWorkspaceRootForTest(null)
    storageSet('activeProjectId', null)
    storageSet('projects', [])
    void setSetting('sshWorkspaceEnabled', false)
    void setSetting('sshWorkspaceHosts', [])
  })

  it('marks detected loopback URLs as remote when SSH execution is active', () => {
    assert.deepEqual(classifyDetectedServerUrl('Local:   http://localhost:4321/'), {
      url: 'http://localhost:4321',
      urlRemote: true,
    })
  })

  it('keeps URLs local when SSH execution is disabled', async () => {
    await setSetting('sshWorkspaceEnabled', false)
    assert.deepEqual(classifyDetectedServerUrl('Local:   http://localhost:4321/'), {
      url: 'http://localhost:4321',
      urlRemote: false,
    })
  })
})

describe('nextBackgroundOperationId', () => {
  const previous = process.env['COPSE_E2E']
  afterEach(() => {
    if (previous === undefined) delete process.env['COPSE_E2E']
    else process.env['COPSE_E2E'] = previous
  })

  it('is a UUID outside e2e', () => {
    delete process.env['COPSE_E2E']
    assert.match(
      nextBackgroundOperationId(),
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
  })

  it('is a stable, unique sequence under e2e so transcript captures do not churn', () => {
    process.env['COPSE_E2E'] = '1'
    const first = nextBackgroundOperationId()
    const second = nextBackgroundOperationId()
    assert.match(first, /^e2e-background-\d+$/)
    assert.notEqual(first, second)
  })
})
