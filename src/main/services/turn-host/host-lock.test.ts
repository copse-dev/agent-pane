import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { claimHostLock as claimNamingStart, processStart, type HostLock } from './host-lock.ts'

/**
 * The lock with no start time read from the system unless a case gives one:
 * the made-up pids here may be real processes on the machine running the
 * tests, whose start times would make every lock file name one.
 */
function claimHostLock(
  path: string,
  pid: number,
  alive: (pid: number) => boolean,
  startOf: (pid: number) => Promise<string | null> = () => Promise.resolve(null),
): Promise<HostLock | null> {
  return claimNamingStart(path, pid, alive, startOf)
}

const dir = mkdtempSync(join(tmpdir(), 'copse-host-lock-'))
after(() => {
  rmSync(dir, { recursive: true, force: true })
})
let n = 0
const file = (): string => join(dir, `turn-host-${String((n += 1))}`, 'host.pid')

describe('the profile host lock', async () => {
  it('lets one host hold it while that host lives', async () => {
    const path = file()
    const first = await claimHostLock(path, 100, () => true)
    assert.ok(first)
    assert.equal(await claimHostLock(path, 200, () => true), null)
    assert.equal(await first.held(), true)
    await first.release()
    assert.ok(await claimHostLock(path, 200, () => true))
  })

  it('takes over at once a lock whose pid a new process took, as after a restart', async () => {
    const path = file()
    let started = '1000'
    const startOf = (): Promise<string | null> => Promise.resolve(started)
    assert.ok(await claimHostLock(path, 100, () => true, startOf))
    assert.equal(readFileSync(path, 'utf8').trim(), '100 1000')
    // The same process, still there and touching the file: held.
    assert.equal(await claimHostLock(path, 200, () => true, startOf), null)
    // The container restarted and pid 100 is now another process.
    started = '5'
    assert.ok(await claimHostLock(path, 200, () => true, startOf))
  })

  it('takes over at once a lock whose holder exited but is not yet reaped', async () => {
    const path = file()
    let start: string | null = '1000'
    const startOf = (): Promise<string | null> => Promise.resolve(start)
    assert.ok(await claimHostLock(path, 100, () => true, startOf))
    // A zombie: its pid still answers, but it says no start time.
    start = null
    assert.ok(await claimHostLock(path, 200, () => true, startOf))
  })

  it('takes over a lock left by a host that is gone', async () => {
    const path = file()
    assert.ok(await claimHostLock(path, 100, () => true))
    const next = await claimHostLock(path, 200, (pid) => pid !== 100)
    assert.ok(next)
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
  })

  it('takes over a lock its holder stopped touching, though another process has that pid', async () => {
    const path = file()
    const first = await claimHostLock(path, 100, () => true)
    assert.ok(first)
    // A fresh lock naming a live pid is held.
    assert.equal(await claimHostLock(path, 200, () => true), null)
    // Untouched for a minute: its host is gone, and pid 100 is now someone else's.
    const old = new Date(Date.now() - 120_000)
    utimesSync(path, old, old)
    const next = await claimHostLock(path, 200, () => true)
    assert.ok(next)
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
    assert.equal(await first.held(), false)
    await first.release()
    await next.release()
  })

  it('keeps its own lock fresh while it holds it', async () => {
    const path = file()
    const lock = await claimHostLock(path, 100, () => true)
    assert.ok(lock)
    const old = new Date(Date.now() - 120_000)
    utimesSync(path, old, old)
    await lock.refresh()
    assert.equal(await claimHostLock(path, 200, () => true), null)
    await lock.release()
  })

  it('tells a host it no longer holds a lock another took', async () => {
    const path = file()
    const lock = await claimHostLock(path, 100, () => true)
    assert.ok(lock)
    writeFileSync(path, '300\n')
    assert.equal(await lock.held(), false)
    // Its release leaves the other host's lock alone.
    await lock.release()
    assert.equal(readFileSync(path, 'utf8').trim(), '300')
  })
})

describe('taking over a stale host lock', async () => {
  it('lets only one of two launchers that both saw it stale through', async () => {
    for (let round = 0; round < 25; round += 1) {
      const path = file()
      assert.ok(await claimHostLock(path, 100, () => true))
      const gone = (pid: number): boolean => pid !== 100
      const locks = await Promise.all([
        claimHostLock(path, 200, gone),
        claimHostLock(path, 300, gone),
      ])
      const winners = locks.filter((lock) => lock !== null)
      assert.equal(winners.length, 1, `round ${String(round)}: one host holds the lock`)
      assert.equal(await winners[0]?.held(), true)
    }
  })

  it('takes over a lock whose text is not a pid', async () => {
    const path = file()
    assert.ok(await claimHostLock(path, 100, () => true))
    writeFileSync(path, 'garbage')
    assert.ok(await claimHostLock(path, 200, () => true))
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
  })

  it('waits out a takeover in progress, and clears one a crash abandoned', async () => {
    const path = file()
    assert.ok(await claimHostLock(path, 100, () => true))
    const takeover = `${path}.takeover-100`
    writeFileSync(takeover, '400\n')
    // The launcher taking over (400) is alive: leave the lock to it.
    assert.equal(await claimHostLock(path, 200, (pid) => pid !== 100), null)
    // It crashed long enough ago, even with its pid now another live
    // process's: this launch clears it and takes over.
    const old = new Date(Date.now() - 60_000)
    utimesSync(takeover, old, old)
    assert.ok(await claimHostLock(path, 200, (pid) => pid !== 100))
    assert.equal(existsSync(takeover), false)
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
  })

  it('leaves the fresh lock of a launcher that took over first', async () => {
    const path = file()
    assert.ok(await claimHostLock(path, 100, () => true))
    // While this launcher (300) checks the stale pid, another (200) finishes
    // taking over: the lock it removes must still be the one it read.
    const alive = (pid: number): boolean => {
      if (pid === 100) {
        rmSync(path)
        writeFileSync(path, '200\n')
        return false
      }
      return pid === 200
    }
    assert.equal(await claimHostLock(path, 300, alive), null)
    assert.equal(readFileSync(path, 'utf8').trim(), '200')
  })

  it(
    "reads a live process's start time, and none for one that exited unreaped",
    { skip: !existsSync('/proc/self/stat') && 'no /proc here' },
    async () => {
      assert.match((await processStart(process.pid)) ?? '', /^\d+$/)
      // A shell starts a child, then becomes a process that never reaps it.
      // The child is stopped only once the shell has become that process, so
      // the shell cannot reap it first: it stays a zombie while that one lives.
      const parent = spawn('sh', ['-c', 'sleep 600 & echo $!; exec sleep 30'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      try {
        const heard: unknown[] = await once(parent.stdout, 'data')
        const pid = Number.parseInt(String(heard[0]), 10)
        const parentPid = parent.pid ?? 0
        const read = (path: string): Promise<string> => readFile(path, 'utf8').catch(() => '')
        // `exec` is done once the shell's command line is sleep's. Mid-exec the
        // command line can read empty, so only a missing stat means it exited.
        let command = ''
        do {
          command = await read(`/proc/${String(parentPid)}/cmdline`)
          if (command === '')
            assert.notEqual(await read(`/proc/${String(parentPid)}/stat`), '', 'the shell exited')
        } while (!command.startsWith('sleep\0'))
        process.kill(pid, 'SIGKILL')
        // The child is gone once its state reads Z; looked at again until then.
        let state = ''
        while (state !== 'Z') {
          const stat = await read(`/proc/${String(pid)}/stat`)
          assert.notEqual(stat, '', 'the child was reaped')
          state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0] ?? ''
        }
        assert.equal(state, 'Z')
        assert.equal(await processStart(pid), null)
      } finally {
        parent.kill()
      }
    },
  )
})
