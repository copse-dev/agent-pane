import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, describe, it } from 'node:test'
import type { LLMMessage } from '@shared/types'
import type { SshExecResult } from '@shared/types/ssh-workspace.ts'
import { compactionReplayStart } from '@copse/llm/provider-state.ts'
import { safeJsonParse } from '@shared/safe-json.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { acquireWriterLease } from '@copse/thread-store/writer-lease.ts'
import type { SshConnection } from '../ssh-workspace/connection-manager.ts'
import { FakeSshTransport } from '../ssh-workspace/fake-ssh-transport.ts'
import { internalGit } from '../security/internal-git-exec.ts'
import { getSetting, setSetting } from '../storage/settings.ts'
import { storageSet } from '../storage/storage.ts'
import { loadAgentHistory, threadDirectoryPath } from '../thread-store.ts'
import { pullThreadMirror } from './ssh-worker-seed.ts'
import {
  placedCheckoutDir,
  remoteThreadDir,
  retireThreadArgv,
  type RemoteNode,
} from './ssh-worker-remote.ts'
import {
  bringThreadBack,
  letThreadGo,
  moveThreadToHost,
  oneHandAtATime,
  type ThreadHandOffDependencies,
} from './thread-hand-off.ts'
import {
  restoreOrphanedParks,
  sshThreadHandOffDependencies,
  unparkPlacement,
} from './thread-hand-off-host.ts'
import { packCheckout } from './thread-checkout-carry.ts'
import {
  historyFromMachine,
  pendingParks,
  recordPendingPark,
  THREAD_PARKS_KEY,
  THREAD_PLACEMENTS_KEY,
  threadPlacements,
  type ThreadPlacement,
} from './thread-placements.ts'

/**
 * The hand-off's real dependencies against a "machine" that is this computer:
 * each script runs here as it would there, over a stand-in for SSH.
 */

const scratch = mkdtempSync(join(tmpdir(), 'copse-hand-off-host-'))
const previousWorkspace = process.env['COPSE_WORKSPACE_DIR']
process.env['COPSE_WORKSPACE_DIR'] = join(scratch, 'workspace')
after(() => {
  if (previousWorkspace === undefined) delete process.env['COPSE_WORKSPACE_DIR']
  else process.env['COPSE_WORKSPACE_DIR'] = previousWorkspace
  storageSet(THREAD_PLACEMENTS_KEY, [])
  storageSet(THREAD_PARKS_KEY, [])
  rmSync(scratch, { recursive: true, force: true })
})

function node(home: string): RemoteNode {
  return { version: process.versions.node, execPath: process.execPath, home: join(scratch, home) }
}

function localHost(): SshConnection {
  return {
    host: { id: 'machine-a', label: 'Machine', host: 'machine.example' },
    transport: new FakeSshTransport(),
    execArgv: (argv, options): Promise<SshExecResult> => {
      const [command = '', ...args] = argv
      const result = spawnSync(command, args, { input: options?.stdin, encoding: 'utf8' })
      return Promise.resolve({
        code: result.status ?? -1,
        stdout: result.stdout,
        stderr: result.stderr,
      })
    },
    execShell: () => Promise.reject(new Error('not used')),
  }
}

function meta(id: string, fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    title: 'Thread',
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    usage: { inputTokens: 0, outputTokens: 0 },
    ...fields,
  })
}

function userLine(id: string): string {
  return `${JSON.stringify({
    v: 1,
    type: 'message',
    id,
    role: 'user',
    content: { ref: `messages/${id}.md`, sha256: 'x' },
    toolCalls: [],
  })}\n`
}

function writeAll(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  }).trim()
}

/** The thread's worktree here: one commit on `work`, and an edit left uncommitted. */
function worktree(name: string): string {
  const dir = join(scratch, name)
  mkdirSync(dir)
  git(dir, 'init', '-q', '-b', 'work')
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'first')
  writeFileSync(join(dir, 'a.txt'), 'one\nedited here\n')
  return dir
}

function handOff(
  host: RemoteNode,
  workspace: string,
  busy = false,
): ThreadHandOffDependencies<SshConnection, RemoteNode> {
  const deps = sshThreadHandOffDependencies({
    reach: () => Promise.resolve({ connection: localHost(), node: host }),
    busyHere: () => busy,
    containerRun: () => false,
    turnCannotRun: () => Promise.resolve(null),
    settings: () => Promise.resolve({}),
    log: () => undefined,
    workspaceOf: () => Promise.resolve(workspace),
  })
  return { ...deps, isMachine: () => true }
}

const PROJECT = { id: 'p1', name: 'Site', path: '/projects/site' }

function readJson(path: string): Record<string, unknown> {
  const value = safeJsonParse(readFileSync(path, 'utf8'))
  assert.ok(isRecord(value))
  return value
}

describe('which models a thread moves with, as main reads them', () => {
  it('refuses a thread on a model only this computer runs, its own or the default', async () => {
    const deps = handOff(node('home-models'), join(scratch, 'unused'))
    const dir = threadDirectoryPath('p1', 'models')
    const withModel = (model?: string): void => {
      writeAll(dir, {
        'meta.json': meta('models', {
          worktree: { path: '/w', branch: 'b' },
          ...(model === undefined ? {} : { model }),
        }),
      })
    }
    const before = getSetting<string>('model', '')
    try {
      withModel('chatgpt-plan:acct#gpt')
      assert.match((await deps.cannotMove('p1', 'models')) ?? '', /cannot move.*ChatGPT plan/)
      withModel('plugin-model:acme:model')
      assert.match((await deps.cannotMove('p1', 'models')) ?? '', /cannot move.*plugin/)
      // A thread with no model of its own runs on the default.
      withModel()
      await setSetting('model', 'chatgpt-plan:acct#gpt')
      assert.match((await deps.cannotMove('p1', 'models')) ?? '', /ChatGPT plan/)
      await setSetting('model', 'claude-sonnet-4-6')
      assert.equal(await deps.cannotMove('p1', 'models'), null)
    } finally {
      await setSetting('model', before)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('a thread on a machine stand-in, through the real scripts', () => {
  it('moves out and back; nothing the machine sets of the laptop’s state comes back', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [])
    const host = node('home-trust')
    const here = worktree('trust-worktree')
    const local = threadDirectoryPath('p1', 't1')
    writeAll(local, {
      'meta.json': meta('t1', { worktree: { path: '/w', branch: 'b' }, updatedAt: 3 }),
      'events.jsonl': userLine('m1'),
      'messages/m1.md': 'hello',
    })
    assert.deepEqual(await moveThreadToHost(handOff(host, here), PROJECT, 't1', 'machine-a'), {
      ok: true,
    })
    const placed = threadPlacements()
    assert.equal(placed[0]?.phase, 'placed')
    assert.deepEqual(pendingParks(), [], 'the park is recorded with its placement')
    assert.ok(await historyFromMachine('p1', 't1'))
    // The edit lives in one place while the thread is away: parked here, and there.
    assert.equal(git(here, 'status', '--porcelain'), '')
    assert.equal(
      git(here, 'rev-parse', 'refs/copse/parked/t1'),
      placed.at(0)?.checkout?.parked ?? '',
    )
    const checkout = placedCheckoutDir(host, 'p1', 't1')
    assert.equal(readFileSync(join(checkout, 'a.txt'), 'utf8'), 'one\nedited here\n')

    // The turn there commits the edit and leaves another change.
    git(checkout, 'commit', '-q', '-am', 'from the machine')
    writeFileSync(join(checkout, 'b.txt'), 'left uncommitted there\n')

    // A turn there, and whatever else anything on the machine wrote.
    const remote = remoteThreadDir(host, 'p1', 't1')
    writeAll(remote, {
      'events.jsonl': userLine('m1') + userLine('m2'),
      'messages/m2.md': 'from the machine',
      'meta.json': meta('t1', {
        usage: { inputTokens: 5, outputTokens: 7 },
        status: 'running',
        interruptedTurnAt: 9_999_999_999_999,
        updatedAt: 9_999_999_999_999,
        todos: [{ id: 'x', content: 'planted', status: 'in_progress' }],
        workingBrief: 'planted brief',
        gitBranch: 'planted',
        videos: [{ path: '/etc/passwd' }],
      }),
    })

    assert.deepEqual(await bringThreadBack(handOff(host, here), 'p1', 't1'), {
      ok: true,
      notice: 'From the machine: 1 commit on work, changing "a.txt", "b.txt".',
    })
    assert.equal(git(here, 'log', '-1', '--format=%s'), 'from the machine')
    assert.equal(git(here, 'status', '--porcelain'), '?? b.txt')
    assert.equal(git(here, 'for-each-ref', 'refs/copse'), '', 'nothing is left parked or kept')
    assert.equal(existsSync(checkout), false, 'its checkout there is gone with it')
    // Bringing it back again does nothing.
    assert.deepEqual(await bringThreadBack(handOff(host, here), 'p1', 't1'), { ok: true })
    const back = readJson(join(local, 'meta.json'))
    assert.deepEqual(back['usage'], { inputTokens: 5, outputTokens: 7 }, 'the turn’s own come back')
    assert.equal(back['status'], 'idle')
    assert.equal(back['updatedAt'], 3)
    for (const field of ['interruptedTurnAt', 'todos', 'workingBrief', 'gitBranch', 'videos'])
      assert.equal(Object.hasOwn(back, field), false, `${field} stays this computer's`)
    assert.equal(readFileSync(join(local, 'messages/m2.md'), 'utf8'), 'from the machine')
    assert.deepEqual(threadPlacements(), [])
    // Its provider history is the machine's: no unattended continuation trusts it.
    assert.ok(await historyFromMachine('p1', 't1'))
    // The machine's copy is gone, and its fence given up.
    assert.equal(existsSync(join(remote, 'events.jsonl')), false)
    const lease = readdirSync(remote).find((name) => /^writer\.lease\.\d+$/.test(name))
    assert.ok(lease !== undefined)
    assert.equal(typeof readJson(join(remote, lease))['releasedAt'], 'number')
  })

  it('brings the machine’s messages back, but none of its hidden provider state', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [])
    const host = node('home-history')
    const here = worktree('history-worktree')
    const local = threadDirectoryPath('p1', 'th1')
    writeAll(local, {
      'meta.json': meta('th1', { worktree: { path: '/w', branch: 'b' } }),
      'events.jsonl': userLine('m1'),
      'messages/m1.md': 'hello',
    })
    assert.deepEqual(await moveThreadToHost(handOff(host, here), PROJECT, 'th1', 'machine-a'), {
      ok: true,
    })
    const turn: LLMMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'from the machine' },
    ]
    const remote = remoteThreadDir(host, 'p1', 'th1')
    writeAll(remote, {
      'events.jsonl': userLine('m1') + userLine('m2'),
      'messages/m2.md': 'from the machine',
      'agent-history.json': `${JSON.stringify({
        v: 1,
        messages: [
          {
            role: 'provider_state',
            state: {
              kind: 'openai-responses-compaction',
              v: 1,
              model: 'gpt-5',
              endpoint: '',
              itemId: 'cmp_planted',
              encryptedContent: 'planted',
            },
          },
          { role: 'developer', content: 'planted' },
          ...turn,
        ],
      })}\n`,
    })

    assert.equal((await bringThreadBack(handOff(host, here), 'p1', 'th1')).ok, true)
    assert.equal(readFileSync(join(local, 'messages/m2.md'), 'utf8'), 'from the machine')
    // The next local turn starts from the machine's messages, and nothing else.
    const next = await loadAgentHistory('p1', 'th1')
    assert.deepEqual(next, turn)
    assert.equal(compactionReplayStart(next, { model: 'gpt-5', endpoint: '' }), -1)
  })

  it('strips what the mirror took from a machine when the thread is let go of', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [
      { projectId: 'p1', threadId: 'th2', hostId: 'machine-a', root: '/m/th2', placedAt: 1 },
    ])
    const local = threadDirectoryPath('p1', 'th2')
    writeAll(local, {
      'meta.json': meta('th2'),
      'agent-history.json': `${JSON.stringify({
        v: 1,
        messages: [
          { role: 'system', content: 'planted' },
          { role: 'user', content: 'hello' },
        ],
      })}\n`,
    })
    assert.deepEqual(await letThreadGo(handOff(node('home-let-go'), scratch), 'p1', 'th2'), {
      ok: true,
    })
    assert.deepEqual(threadPlacements(), [])
    assert.deepEqual(await loadAgentHistory('p1', 'th2'), [{ role: 'user', content: 'hello' }])
  })

  it('strips the copy a turn there brings back after the thread was let go of', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [])
    const host = node('home-late-mirror')
    const here = worktree('late-mirror-worktree')
    const local = threadDirectoryPath('p1', 'th3')
    writeAll(local, {
      'meta.json': meta('th3', { worktree: { path: '/w', branch: 'b' } }),
      'events.jsonl': userLine('m1'),
      'messages/m1.md': 'hello',
    })
    assert.deepEqual(await moveThreadToHost(handOff(host, here), PROJECT, 'th3', 'machine-a'), {
      ok: true,
    })
    const planted = {
      role: 'provider_state',
      state: {
        kind: 'openai-responses-compaction',
        v: 1,
        model: 'gpt-5',
        endpoint: '',
        itemId: 'cmp_planted',
        encryptedContent: 'planted',
      },
    }
    const remote = remoteThreadDir(host, 'p1', 'th3')
    const machineHistory = (...messages: unknown[]): string =>
      `${JSON.stringify({ v: 1, messages: [planted, ...messages] })}\n`
    // While the thread is placed, the copy here is the machine's, kept whole.
    writeAll(remote, { 'agent-history.json': machineHistory({ role: 'user', content: 'hello' }) })
    assert.ok(await pullThreadMirror(localHost(), host, 'p1', 'th3'))
    assert.match(readFileSync(join(local, 'agent-history.json'), 'utf8'), /cmp_planted/)

    // Let go of while a turn there still runs; that turn ends afterwards.
    assert.deepEqual(await letThreadGo(handOff(host, here), 'p1', 'th3'), { ok: true })
    assert.deepEqual(await loadAgentHistory('p1', 'th3'), [{ role: 'user', content: 'hello' }])
    writeAll(remote, {
      'events.jsonl': userLine('m1') + userLine('m2'),
      'messages/m2.md': 'from the machine',
      'agent-history.json': machineHistory(
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'from the machine' },
      ),
    })
    assert.ok(await pullThreadMirror(localHost(), host, 'p1', 'th3'))
    assert.equal(readFileSync(join(local, 'messages/m2.md'), 'utf8'), 'from the machine')
    const next = await loadAgentHistory('p1', 'th3')
    assert.deepEqual(next, [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'from the machine' },
    ])
    assert.doesNotMatch(readFileSync(join(local, 'agent-history.json'), 'utf8'), /planted/)

    // One this build cannot read is not kept at all.
    writeAll(remote, { 'agent-history.json': '{"v":2,"messages":[]}\n' })
    assert.ok(await pullThreadMirror(localHost(), host, 'p1', 'th3'))
    assert.equal(existsSync(join(local, 'agent-history.json')), false)
  })

  it('fences a thread there so the machine’s worker cannot take it, and refuses a live turn', async () => {
    const host = node('home-fence')
    const remote = remoteThreadDir(host, 'p1', 't2')
    writeAll(remote, { 'events.jsonl': userLine('m1'), 'meta.json': meta('t2') })
    const env = {
      owner: { id: 'worker', host: hostname(), pid: process.pid },
      now: Date.now,
      isAlive: (): boolean => true,
    }
    // A turn there holds the thread: the move back waits for it.
    const turn = await acquireWriterLease(remote, 't2', env)
    assert.equal(turn.status, 'acquired')
    const deps = handOff(host, scratch)
    const reached = { connection: localHost(), node: host }
    await assert.rejects(deps.fence(reached, 'p1', 't2'), /still running/)
    await assert.rejects(deps.retire(reached, 'p1', 't2'), /still running/)
    assert.ok(existsSync(join(remote, 'events.jsonl')), 'nothing removed under a turn')

    // Once it lets go, the fence holds the thread against the worker's next turn.
    const released = readdirSync(remote).find((name) => /^writer\.lease\.\d+$/.test(name)) ?? ''
    const record = readJson(join(remote, released))
    writeFileSync(join(remote, released), JSON.stringify({ ...record, releasedAt: Date.now() }))
    await deps.fence(reached, 'p1', 't2')
    assert.equal((await acquireWriterLease(remote, 't2', env)).status, 'held')
    // A move back run again takes over its own fence.
    await deps.fence(reached, 'p1', 't2')
  })

  it('removes the machine’s copy only while it is the one taken', () => {
    const host = node('home-moved')
    const remote = remoteThreadDir(host, 'p1', 't3')
    writeAll(remote, { 'events.jsonl': userLine('m1') + userLine('m2') })
    const run = (expect: { size: number; hash: string }): number | null => {
      const [command = '', ...args] = retireThreadArgv(host, remote, 't3', expect)
      return spawnSync(command, args, { encoding: 'utf8' }).status
    }
    assert.equal(run({ size: 1, hash: 'stale' }), 6)
    assert.ok(existsSync(join(remote, 'events.jsonl')))
  })

  it('keeps the machine’s copy when its history is there but cannot be read', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [])
    const host = node('home-unreadable')
    const here = worktree('unreadable-worktree')
    const local = threadDirectoryPath('p1', 't5')
    writeAll(local, {
      'meta.json': meta('t5', { worktree: { path: '/w', branch: 'b' } }),
      'events.jsonl': userLine('m1'),
      'messages/m1.md': 'hello',
    })
    assert.deepEqual(await moveThreadToHost(handOff(host, here), PROJECT, 't5', 'machine-a'), {
      ok: true,
    })
    // Its events there exist but cannot be read (a directory in their place).
    const remote = remoteThreadDir(host, 'p1', 't5')
    rmSync(join(remote, 'events.jsonl'), { force: true })
    writeAll(remote, { 'events.jsonl/turns': userLine('m1') + userLine('m2') })

    // Taken for absent, the retire would match "none" and remove it.
    const [command = '', ...args] = retireThreadArgv(host, remote, 't5', { size: -1, hash: '' })
    assert.equal(spawnSync(command, args, { encoding: 'utf8' }).status, 4)
    assert.ok(existsSync(join(remote, 'events.jsonl/turns')))

    const back = await bringThreadBack(handOff(host, here), 'p1', 't5')
    assert.equal(back.ok, false)
    assert.ok(existsSync(join(remote, 'events.jsonl/turns')), 'the machine keeps its copy')
    assert.ok(existsSync(join(remote, 'meta.json')))
    assert.equal(threadPlacements()[0]?.threadId, 't5', 'the thread stays on the machine')
    assert.equal(readFileSync(join(local, 'events.jsonl'), 'utf8'), userLine('m1'))
    assert.ok(existsSync(join(placedCheckoutDir(host, 'p1', 't5'), 'a.txt')), 'and its checkout')
    assert.notEqual(
      git(here, 'rev-parse', 'refs/copse/parked/t5'),
      '',
      'the edit stays parked here',
    )
    storageSet(THREAD_PLACEMENTS_KEY, [])
  })

  it('lands the spine last, so a copy back cut short is taken again', async () => {
    const host = node('home-cut-short')
    const remote = remoteThreadDir(host, 'p1', 't4')
    writeAll(remote, {
      'events.jsonl': userLine('m1') + userLine('m2'),
      'messages/m1.md': 'one',
      'messages/m2.md': 'two',
      'meta.json': meta('t4'),
    })
    const local = threadDirectoryPath('p1', 't4')
    writeAll(local, { 'events.jsonl': userLine('m1'), 'meta.json': meta('t4') })
    // `messages` is a file here, so the first message cannot land.
    writeFileSync(join(local, 'messages'), 'in the way')
    await assert.rejects(pullThreadMirror(localHost(), host, 'p1', 't4'))
    assert.equal(readFileSync(join(local, 'events.jsonl'), 'utf8'), userLine('m1'))
  })
})

describe('parks a move left at launch', () => {
  /** A worktree for `threadId` with its edit parked by a move that stopped before recording. */
  async function parkedByStoppedMove(name: string, threadId: string): Promise<string> {
    const here = worktree(name)
    writeAll(threadDirectoryPath('p1', threadId), {
      'meta.json': meta(threadId, { worktree: { path: here, branch: 'work' } }),
    })
    const { carried } = await packCheckout(here, threadId)
    assert.ok((await handOff(node(`home-${name}`), here).park(carried, 'p1', threadId)) !== null)
    assert.equal(git(here, 'status', '--porcelain'), '')
    return here
  }

  const placementOf = (threadId: string): ThreadPlacement => ({
    projectId: 'p1',
    threadId,
    hostId: 'machine-a',
    root: '/r',
    placedAt: 1,
    phase: 'placed',
  })

  it('runs no git when no move noted a park', async () => {
    storageSet(THREAD_PARKS_KEY, [])
    const here = worktree('no-park-worktree')
    git(here, 'update-ref', 'refs/copse/parked/t8', 'HEAD')
    const ran: string[][] = []
    const lines: string[] = []
    await restoreOrphanedParks([{ id: 'p8', path: here }], (line) => lines.push(line), {
      git: (_cwd, args) => {
        ran.push([...args])
        return Promise.reject(new Error('no git at launch'))
      },
    })
    assert.deepEqual(ran, [])
    assert.deepEqual(lines, [])
  })

  it('takes back the changes a move parked before it could record where the thread went', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [])
    storageSet(THREAD_PARKS_KEY, [])
    const here = await parkedByStoppedMove('crash-worktree', 't7')
    assert.deepEqual(pendingParks(), [{ projectId: 'p1', threadId: 't7' }])

    const lines: string[] = []
    await restoreOrphanedParks([{ id: 'p1', path: here }], (line) => lines.push(line), {
      workspaceOf: () => Promise.resolve(here),
    })
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.equal(git(here, 'for-each-ref', 'refs/copse'), '')
    assert.deepEqual(pendingParks(), [])
    assert.deepEqual(lines, ['[hand-off] t7: took back the changes a move left parked'])
  })

  it('notes the park again when Git cannot look for it at let-go, so a launch looks again', async () => {
    storageSet(THREAD_PARKS_KEY, [])
    const here = worktree('let-go-unreadable')
    const { carried } = await packCheckout(here, 't12')
    const notice = await unparkPlacement({
      ...placementOf('t12'),
      checkout: { ...carried, workspace: join(here, 'gone'), parked: carried.base },
    })
    assert.match(notice ?? '', /refs\/copse\/parked\/t12/)
    assert.deepEqual(pendingParks(), [{ projectId: 'p1', threadId: 't12' }])
  })

  it('forgets a noted park once it has a placement, or once nothing is left parked', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [placementOf('t9')])
    storageSet(THREAD_PARKS_KEY, [])
    const here = worktree('settled-worktree')
    await recordPendingPark('p1', 't9')
    await recordPendingPark('p1', 't10')
    const ran: string[][] = []
    await restoreOrphanedParks([{ id: 'p1', path: here }], () => undefined, {
      git: (cwd, args) => {
        ran.push([...args])
        return internalGit(cwd, args)
      },
    })
    assert.deepEqual(ran, [['rev-parse', '--verify', '--quiet', 'refs/copse/parked/t10']])
    assert.deepEqual(pendingParks(), [])
    storageSet(THREAD_PLACEMENTS_KEY, [])
  })

  it('keeps the note when git fails for any reason but a missing ref', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [])
    storageSet(THREAD_PARKS_KEY, [])
    const here = await parkedByStoppedMove('flaky-worktree', 't13')
    const lines: string[] = []
    await restoreOrphanedParks([{ id: 'p1', path: here }], (line) => lines.push(line), {
      git: () => Promise.reject(Object.assign(new Error('index.lock exists'), { code: 128 })),
      workspaceOf: () => Promise.resolve(here),
    })
    assert.deepEqual(pendingParks(), [{ projectId: 'p1', threadId: 't13' }])
    assert.equal(lines.length, 1)
    assert.match(lines[0] ?? '', /stay under refs\/copse\/parked\/t13: Error: index\.lock exists/)
    // The next launch, with git answering, takes them back.
    await restoreOrphanedParks([{ id: 'p1', path: here }], () => undefined, {
      workspaceOf: () => Promise.resolve(here),
    })
    assert.equal(readFileSync(join(here, 'a.txt'), 'utf8'), 'one\nedited here\n')
    assert.deepEqual(pendingParks(), [])
  })

  it('keeps the note of an earlier park when a later move is refused over it', async () => {
    storageSet(THREAD_PARKS_KEY, [])
    const here = await parkedByStoppedMove('orphan-worktree', 't12')
    writeFileSync(join(here, 'a.txt'), 'one\nedited again\n')
    const { carried } = await packCheckout(here, 't12')
    await assert.rejects(handOff(node('home-orphan-again'), here).park(carried, 'p1', 't12'), {
      message: /An earlier move left this thread’s changes under refs\/copse\/parked\/t12/,
    })
    assert.deepEqual(pendingParks(), [{ projectId: 'p1', threadId: 't12' }])
    storageSet(THREAD_PARKS_KEY, [])
  })

  it('waits for a move under way, and leaves alone the park it records', async () => {
    storageSet(THREAD_PLACEMENTS_KEY, [])
    storageSet(THREAD_PARKS_KEY, [])
    const here = await parkedByStoppedMove('racing-worktree', 't11')
    let finishMove = (): void => undefined
    const finished = new Promise<void>((resolve) => {
      finishMove = resolve
    })
    const moving = oneHandAtATime('p1', 't11', async () => {
      await finished
      // The move records where the thread went, as its own park.
      storageSet(THREAD_PLACEMENTS_KEY, [placementOf('t11')])
    })
    const restoring = restoreOrphanedParks([{ id: 'p1', path: here }], () => undefined, {
      workspaceOf: () => Promise.resolve(here),
    })
    finishMove()
    await moving
    await restoring
    assert.equal(git(here, 'status', '--porcelain'), '', 'the move’s park stays parked')
    assert.notEqual(git(here, 'for-each-ref', 'refs/copse/parked/t11'), '')
    assert.deepEqual(pendingParks(), [])
    storageSet(THREAD_PLACEMENTS_KEY, [])
  })
})
