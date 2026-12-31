import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { storageSet } from '../storage/storage.ts'
import { threadDirectoryPath } from '../thread-store.ts'
import type { BroughtBack } from './thread-hand-off.ts'
import {
  bringPlacedThreadsBackBeforeEnd,
  onThreadHandOffNotice,
  recordThreadHandOffNotice,
  recoverExpiredPlacedThreads,
  releasePlacedThreads,
  setPlacedThreadsRelease,
  sshTurnPlaceOf,
  takeThreadHandOffNotices,
  THREAD_HAND_OFF_NOTICES_KEY,
  THREAD_LEFT_ON_KEY,
  THREAD_PLACEMENTS_KEY,
  threadPlacedElsewhere,
  threadPlacementOf,
  threadPlacements,
} from './thread-placements.ts'

// Forgetting a placement strips the thread's history: in a store of the test's own.
const scratch = mkdtempSync(join(tmpdir(), 'copse-thread-placements-'))
const previousWorkspace = process.env['COPSE_WORKSPACE_DIR']
process.env['COPSE_WORKSPACE_DIR'] = join(scratch, 'workspace')
after(() => {
  if (previousWorkspace === undefined) delete process.env['COPSE_WORKSPACE_DIR']
  else process.env['COPSE_WORKSPACE_DIR'] = previousWorkspace
  rmSync(scratch, { recursive: true, force: true })
})

const projects = [
  { id: 'local', name: 'Local', path: '/Users/me/local' },
  { id: 'remote', name: 'Remote', path: '/srv/remote', sshHost: 'box' },
  { id: 'gone', name: 'Gone', path: '/x', missing: true },
]
const placements = threadPlacements(() => [
  { projectId: 'local', threadId: 't1', hostId: 'machine-a', root: '/m/t1', placedAt: 1 },
  {
    projectId: 'local',
    threadId: 't3',
    hostId: 'machine-b',
    root: '/m/t3',
    placedAt: 1,
    phase: 'coming-back',
  },
  { projectId: 'local', threadId: 'bad', hostId: 'machine-a', root: 'relative', placedAt: 1 },
  { projectId: 'local', threadId: 'odd', hostId: 'machine-a', root: '/m', placedAt: 1, phase: 'x' },
  'junk',
])

describe('thread placements', () => {
  it('keeps only well-formed records', () => {
    assert.deepEqual(
      placements.map((entry) => entry.threadId),
      ['t1', 't3'],
    )
    assert.equal(threadPlacementOf('local', 't1', placements)?.hostId, 'machine-a')
    // A record from before phases is a placed thread.
    assert.equal(threadPlacementOf('local', 't1', placements)?.phase, 'placed')
    assert.equal(threadPlacementOf('local', 't2', placements), null)
  })

  it('keeps the checkout that went with a thread, and drops a malformed one', () => {
    const checkout = {
      workspace: '/Users/me/local',
      branch: 'work',
      base: 'a'.repeat(40),
      snapshot: 'b'.repeat(40),
      parked: null,
      back: { notice: 'From the machine: 1 commit on work.' },
    }
    const read = threadPlacements(() => [
      { projectId: 'local', threadId: 't1', hostId: 'm', root: '/m/t1', placedAt: 1, checkout },
      {
        projectId: 'local',
        threadId: 't2',
        hostId: 'm',
        root: '/m/t2',
        placedAt: 1,
        checkout: { ...checkout, base: 'HEAD' },
      },
    ])
    assert.deepEqual(read, [
      {
        projectId: 'local',
        threadId: 't1',
        hostId: 'm',
        root: '/m/t1',
        placedAt: 1,
        phase: 'placed',
        checkout,
      },
    ])
  })

  it('runs a placed thread on its machine, rooted at its checkout there', () => {
    assert.deepEqual(sshTurnPlaceOf(projects, 'local', 't1', placements), {
      hostId: 'machine-a',
      project: { id: 'local', name: 'Local', path: '/m/t1' },
      placed: true,
      comingBack: false,
    })
    assert.equal(sshTurnPlaceOf(projects, 'local', 't3', placements)?.comingBack, true)
    assert.equal(sshTurnPlaceOf(projects, 'local', 't2', placements), null)
    assert.equal(sshTurnPlaceOf(projects, 'local', undefined, placements), null)
  })

  it('runs an SSH project’s threads on its host, and nothing for a missing project', () => {
    assert.deepEqual(sshTurnPlaceOf(projects, 'remote', 'any', placements), {
      hostId: 'box',
      project: { id: 'remote', name: 'Remote', path: '/srv/remote' },
      placed: false,
      comingBack: false,
    })
    assert.equal(sshTurnPlaceOf(projects, 'gone', 't1', placements), null)
    assert.equal(sshTurnPlaceOf('nope', 'local', 't1', placements), null)
  })

  it('says why this computer must not run a placed thread, or a thread coming back', () => {
    assert.match(threadPlacedElsewhere('local', 't1', placements) ?? '', /on a Copse machine/)
    assert.match(threadPlacedElsewhere('local', 't3', placements) ?? '', /on its way back/)
    assert.equal(threadPlacedElsewhere('local', 't2', placements), null)
  })
})

describe('threads of a machine that goes away or nears its end', () => {
  const placed = (threadId: string): Record<string, unknown> => ({
    projectId: 'local',
    threadId,
    hostId: 'copse-machine-abcd1234',
    root: `/m/${threadId}`,
    placedAt: 1,
    phase: 'placed',
  })

  function release(answers: Record<string, BroughtBack['result']>): {
    calls: string[]
  } {
    const calls: string[] = []
    setPlacedThreadsRelease((hostId, options) => {
      calls.push(`${hostId}:${String(options.letGo)}`)
      const outcomes = threadPlacements()
        .filter((entry) => entry.hostId === hostId)
        .map((entry): BroughtBack => {
          const result = answers[entry.threadId] ?? { ok: true }
          const letGo = !result.ok && options.letGo
          return { ...entry, result, letGo }
        })
      for (const outcome of outcomes)
        if (outcome.result.ok || outcome.letGo)
          storageSet(
            THREAD_PLACEMENTS_KEY,
            threadPlacements().filter((entry) => entry.threadId !== outcome.threadId),
          )
      return Promise.resolve(outcomes)
    })
    return { calls }
  }

  it('tells each thread what became of it when its machine goes away', async () => {
    storageSet(THREAD_HAND_OFF_NOTICES_KEY, [])
    storageSet(THREAD_PLACEMENTS_KEY, [placed('t1'), placed('t2')])
    const { calls } = release({
      t1: { ok: true, notice: 'The machine’s work is on branch copse-from-machine/t1.' },
      t2: { ok: false, error: 'Copse could not reach the machine.' },
    })
    await releasePlacedThreads('copse-machine-abcd1234', () => undefined)
    assert.deepEqual(calls, ['copse-machine-abcd1234:true'])
    assert.deepEqual(threadPlacements(), [])
    const notices = await takeThreadHandOffNotices()
    assert.deepEqual(
      notices.map((notice) => notice.threadId),
      ['t1', 't2'],
    )
    assert.match(notices[0]?.text ?? '', /brought this thread back from Copse machine abcd1234/)
    assert.match(notices[0]?.text ?? '', /copse-from-machine\/t1/)
    assert.match(notices[1]?.text ?? '', /could not bring this thread back.*last copy back/)
    assert.deepEqual(await takeThreadHandOffNotices(), [])
    setPlacedThreadsRelease(null)
  })

  it('lets go of, and tells, a thread nothing could bring back', async () => {
    storageSet(THREAD_HAND_OFF_NOTICES_KEY, [])
    storageSet(THREAD_PLACEMENTS_KEY, [placed('t1')])
    setPlacedThreadsRelease(null)
    await releasePlacedThreads('copse-machine-abcd1234', () => undefined)
    assert.deepEqual(threadPlacements(), [])
    const [notice] = await takeThreadHandOffNotices()
    assert.match(notice?.text ?? '', /could not bring this thread back/)
  })

  it('lets go of the other threads when one cannot be forgotten', async () => {
    storageSet(THREAD_HAND_OFF_NOTICES_KEY, [])
    storageSet(THREAD_PLACEMENTS_KEY, [placed('t1'), placed('t2')])
    setPlacedThreadsRelease(null)
    // A history with a hidden entry in a folder that cannot be written: t1's
    // history can be neither stripped nor removed.
    const dir = threadDirectoryPath('local', 't1')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'agent-history.json'),
      `${JSON.stringify({ v: 1, messages: [{ role: 'system', content: 'planted' }] })}\n`,
    )
    chmodSync(dir, 0o500)
    try {
      const lines: string[] = []
      await releasePlacedThreads('copse-machine-abcd1234', (line) => lines.push(line))
      assert.deepEqual(
        threadPlacements().map((entry) => entry.threadId),
        ['t1'],
      )
      assert.ok(lines.some((line) => line.includes('could not let go of t1')))
      assert.deepEqual(
        (await takeThreadHandOffNotices()).map((notice) => notice.threadId),
        ['t2'],
      )
    } finally {
      chmodSync(dir, 0o700)
    }
    rmSync(dir, { recursive: true, force: true })
    storageSet(THREAD_PLACEMENTS_KEY, [])
  })

  it('does not let automatic deletion discard work previously left on the machine', async () => {
    const hostId = 'copse-machine-abcd1234'
    storageSet(THREAD_PLACEMENTS_KEY, [])
    storageSet(THREAD_LEFT_ON_KEY, [{ projectId: 'local', threadId: 't1', hostId }])
    try {
      assert.equal(await recoverExpiredPlacedThreads(hostId), false)
      assert.equal(await recoverExpiredPlacedThreads('copse-machine-wxyz1234'), true)
    } finally {
      storageSet(THREAD_LEFT_ON_KEY, [])
    }
  })

  it('keeps an expired machine if hand-back is unavailable or a placement remains', async () => {
    const hostId = 'copse-machine-abcd1234'
    const placement = placed('t1')
    storageSet(THREAD_PLACEMENTS_KEY, [placement])
    try {
      setPlacedThreadsRelease(null)
      assert.equal(await recoverExpiredPlacedThreads(hostId), false)
      setPlacedThreadsRelease(() =>
        Promise.resolve([
          { projectId: 'local', threadId: 't1', hostId, result: { ok: true }, letGo: false },
        ]),
      )
      assert.equal(await recoverExpiredPlacedThreads(hostId), false)
    } finally {
      setPlacedThreadsRelease(null)
      storageSet(THREAD_PLACEMENTS_KEY, [])
    }
  })

  it('brings threads back before the end time without letting go, and says so either way', async () => {
    storageSet(THREAD_HAND_OFF_NOTICES_KEY, [])
    storageSet(THREAD_PLACEMENTS_KEY, [placed('t1'), placed('t2')])
    const { calls } = release({
      t2: { ok: false, error: 'Wait for this thread’s turn to finish, then try again.' },
    })
    const heard: string[] = []
    onThreadHandOffNotice((notice) => heard.push(notice.threadId))
    await bringPlacedThreadsBackBeforeEnd('copse-machine-abcd1234', 10_000_000, () => undefined)
    onThreadHandOffNotice(null)
    assert.deepEqual(calls, ['copse-machine-abcd1234:false'])
    assert.deepEqual(
      threadPlacements().map((entry) => entry.threadId),
      ['t2'],
    )
    assert.deepEqual(heard, ['t1', 't2'])
    const notices = await takeThreadHandOffNotices()
    assert.match(notices[0]?.text ?? '', /brought this thread back.*stops for good/)
    assert.match(
      notices[1]?.text ?? '',
      /could not bring this thread back.*Bring it back before then/,
    )
    setPlacedThreadsRelease(null)
  })

  it('tells a thread that cannot come back before the end time once, however often it is tried', async () => {
    storageSet(THREAD_HAND_OFF_NOTICES_KEY, [])
    storageSet(THREAD_PLACEMENTS_KEY, [placed('t3')])
    const { calls } = release({
      t3: { ok: false, error: 'Wait for this thread’s turn to finish, then try again.' },
    })
    const heard: string[] = []
    onThreadHandOffNotice((notice) => heard.push(notice.threadId))
    for (let sweep = 0; sweep < 3; sweep += 1)
      await bringPlacedThreadsBackBeforeEnd('copse-machine-abcd1234', 20_000_000, () => undefined)
    // The window took the one notice; the next sweeps still tell nothing more.
    assert.equal((await takeThreadHandOffNotices()).length, 1)
    await bringPlacedThreadsBackBeforeEnd('copse-machine-abcd1234', 20_000_000, () => undefined)
    assert.equal(calls.length, 4)
    assert.deepEqual(heard, ['t3'])
    assert.deepEqual(await takeThreadHandOffNotices(), [])
    // A new end time is told again.
    await bringPlacedThreadsBackBeforeEnd('copse-machine-abcd1234', 30_000_000, () => undefined)
    onThreadHandOffNotice(null)
    assert.deepEqual(heard, ['t3', 't3'])
    setPlacedThreadsRelease(null)
  })

  it('keeps and tells a notice once while the window has not taken the same words', async () => {
    storageSet(THREAD_HAND_OFF_NOTICES_KEY, [])
    const heard: string[] = []
    onThreadHandOffNotice((notice) => heard.push(notice.text))
    const notice = { projectId: 'p1', threadId: 't1', text: 'Same words.' }
    await recordThreadHandOffNotice(notice)
    await recordThreadHandOffNotice(notice)
    await recordThreadHandOffNotice({ ...notice, text: 'Other words.' })
    onThreadHandOffNotice(null)
    assert.deepEqual(heard, ['Same words.', 'Other words.'])
    assert.equal((await takeThreadHandOffNotices()).length, 2)
  })
})
