import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { MACHINE_WATCHDOG_SCRIPT } from './machine-watchdog-script.ts'

/**
 * The worker's watchdog, run as the worker runs it, with a stand-in `sshd`.
 * Its exit code is what the container's `on-failure` restart policy reads:
 * 0 for a machine that stopped itself (stays stopped), 1 for `sshd` dying on
 * its own (restarted).
 */

interface Outcome {
  code: number | null
  events: Array<Record<string, unknown>>
}

describe('Copse machine watchdog', { skip: process.platform === 'win32' }, () => {
  let dir: string
  let script: string

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'copse-watchdog-'))
    script = join(dir, 'watchdog.cjs')
    writeFileSync(script, MACHINE_WATCHDOG_SCRIPT)
  })
  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function fakeSshd(name: string, body: string): string {
    const path = join(dir, name)
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }

  function run(env: Record<string, string>, onStart?: (pid: number) => void): Promise<Outcome> {
    const child = spawn(process.execPath, [script], {
      env: {
        ...process.env,
        COPSE_WATCHDOG_CHECK_MS: '20',
        ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    const events: Array<Record<string, unknown>> = []
    let buffered = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      buffered += chunk
      const lines = buffered.split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        try {
          const parsed: unknown = JSON.parse(line)
          if (typeof parsed === 'object' && parsed !== null) {
            const event = Object.fromEntries(Object.entries(parsed))
            events.push(event)
            if (event['kind'] === 'watching' && child.pid !== undefined) onStart?.(child.pid)
          }
        } catch {
          // Not a watchdog line.
        }
      }
    })
    return new Promise((resolve) => {
      child.on('exit', (code) => {
        resolve({ code, events })
      })
    })
  }

  it('stops at its lifetime, whatever runs, and exits 0 so the machine stays stopped', async () => {
    const outcome = await run({
      COPSE_SSHD_BIN: fakeSshd('sshd-forever', 'exec sleep 600'),
      COPSE_ENDS_AT: String(Date.now() - 1),
    })
    assert.equal(outcome.code, 0)
    assert.ok(outcome.events.some((e) => e['kind'] === 'stopping' && e['reason'] === 'lifetime'))
  })

  it('stops when idle with no SSH connection and nothing written', async () => {
    const outcome = await run({
      COPSE_SSHD_BIN: fakeSshd('sshd-idle', 'exec sleep 600'),
      COPSE_IDLE_MS: '1',
    })
    assert.equal(outcome.code, 0)
    assert.ok(outcome.events.some((e) => e['kind'] === 'stopping' && e['reason'] === 'idle'))
  })

  it('exits 1 when sshd dies on its own, so the container is restarted', async () => {
    const outcome = await run({ COPSE_SSHD_BIN: fakeSshd('sshd-dies', 'exit 3') })
    assert.equal(outcome.code, 1)
    assert.ok(outcome.events.some((e) => e['kind'] === 'sshd-exited' && e['code'] === 3))
  })

  it('stops on SIGTERM, as docker stop sends', async () => {
    const outcome = await run(
      { COPSE_SSHD_BIN: fakeSshd('sshd-term', 'exec sleep 600') },
      (pid) => {
        process.kill(pid, 'SIGTERM')
      },
    )
    assert.equal(outcome.code, 0)
    assert.ok(outcome.events.some((e) => e['kind'] === 'stopping' && e['reason'] === 'signal'))
  })
})

const zDecision = z.object({
  lastActive: z.number(),
  stop: z.enum(['lifetime', 'idle']).nullable(),
})

/** Call one of the script's exports, as it exports them when required rather than run. */
function exported(loaded: unknown, name: string, ...args: unknown[]): unknown {
  const fn: unknown =
    typeof loaded === 'object' && loaded !== null ? Reflect.get(loaded, name) : null
  if (typeof fn !== 'function') throw new Error(`the watchdog script does not export ${name}`)
  const result: unknown = Reflect.apply(fn, undefined, args)
  return result
}

describe('Copse machine watchdog decisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'copse-watchdog-decisions-'))
  const script = join(dir, 'watchdog.cjs')
  writeFileSync(script, MACHINE_WATCHDOG_SCRIPT)
  const loaded: unknown = createRequire(import.meta.url)(script)
  const watchdog = {
    decide: (input: {
      now: number
      endsAt: number
      idleMs: number
      lastActive: number
      connected: boolean
      wrote: number
    }): z.infer<typeof zDecision> => zDecision.parse(exported(loaded, 'decide', input)),
    connectedClients: (text: string, port: number): string[] =>
      z.array(z.string()).parse(exported(loaded, 'connectedClients', text, port)),
    newestWrite: async (root: string, now: number, budget?: number): Promise<number> =>
      z.number().parse(await exported(loaded, 'newestWrite', root, now, budget)),
  }
  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const HOUR = 60 * 60_000
  const base = { now: 10 * HOUR, endsAt: 0, idleMs: HOUR, lastActive: 0, wrote: 0 }

  it('stays up while connected, and stops once idle past the limit', () => {
    assert.deepEqual(watchdog.decide({ ...base, connected: true }), {
      lastActive: base.now,
      stop: null,
    })
    assert.equal(watchdog.decide({ ...base, connected: false }).stop, 'idle')
  })

  it('counts a recent write as activity, but not one dated in the future', () => {
    const recent = watchdog.decide({ ...base, connected: false, wrote: base.now - 60_000 })
    assert.deepEqual(recent, { lastActive: base.now - 60_000, stop: null })
    const future = watchdog.decide({ ...base, connected: false, wrote: base.now + HOUR })
    assert.equal(future.stop, 'idle')
  })

  it('stops at its lifetime even while connected and writing', () => {
    const decision = watchdog.decide({
      ...base,
      endsAt: base.now,
      lastActive: base.now,
      connected: true,
      wrote: base.now,
    })
    assert.equal(decision.stop, 'lifetime')
  })

  it('reads established connections to the SSH port, with the client each comes from', () => {
    // Columns as /proc/net/tcp writes them: local, remote, state (01 established, 0A listening).
    const tcp = [
      '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid',
      '   0: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0',
      '   1: 030012AC:0016 020012AC:D2F0 01 00000000:00000000 00:00000000 00000000     0',
      '   2: 0100007F:0016 0100007F:A1B2 01 00000000:00000000 00:00000000 00000000  1001',
      '   3: 030012AC:C350 020012AC:0016 01 00000000:00000000 00:00000000 00000000  1001',
    ].join('\n')
    assert.deepEqual(watchdog.connectedClients(tcp, 22), ['172.18.0.2', '127.0.0.1'])
    const tcp6 = [
      '  sl  local_address                         remote_address                        st',
      '   0: 0000000000000000FFFF0000030012AC:0016 0000000000000000FFFF0000020012AC:D2F0 01',
    ].join('\n')
    assert.deepEqual(watchdog.connectedClients(tcp6, 22), ['172.18.0.2'])
  })

  it('finds the newest write, skipping dependency trees and reaching the turn host first', async () => {
    const home = join(dir, 'home')
    // Whole seconds, so the times set here read back exactly.
    const now = Math.floor(Date.now() / 1000) * 1000
    const at = (path: string, ms: number): void => {
      utimesSync(path, ms / 1000, ms / 1000)
    }
    mkdirSync(join(home, 'project', 'node_modules', 'dep'), { recursive: true })
    // The R3 worker's layout under ~/.copse: its shared profile holds the turn host's lock.
    const profile = join(home, 'worker', 'profile')
    const turnHost = join(profile, 'user-data', 'turn-host')
    mkdirSync(turnHost, { recursive: true })
    for (let i = 0; i < 50; i++) writeFileSync(join(home, 'project', `file-${String(i)}`), '')
    writeFileSync(join(home, 'project', 'node_modules', 'dep', 'index.js'), '')
    writeFileSync(join(turnHost, 'host.pid'), '1\n')
    writeFileSync(join(home, 'later'), '')
    for (const path of [
      home,
      join(home, 'project'),
      join(home, 'project', 'node_modules'),
      join(home, 'worker'),
      profile,
      join(profile, 'user-data'),
      turnHost,
      ...Array.from({ length: 50 }, (_, i) => join(home, 'project', `file-${String(i)}`)),
    ]) {
      at(path, now - 10 * HOUR)
    }
    at(join(home, 'project', 'node_modules', 'dep', 'index.js'), now - HOUR)
    at(join(home, 'project', 'node_modules', 'dep'), now - HOUR)
    at(join(turnHost, 'host.pid'), now - 2 * HOUR)
    at(join(home, 'later'), now + HOUR)

    // A write dated in the future is ignored, and node_modules is never walked.
    assert.equal(await watchdog.newestWrite(home, now), now - 2 * HOUR)
    // With almost no budget, the turn host's heartbeat is still read.
    assert.equal(await watchdog.newestWrite(home, now, 1), now - 2 * HOUR)
    // A fresh write counts. Its time is set, since a file system's clock can read a
    // fraction of a millisecond past Date.now() (APFS), which would date it in the future.
    writeFileSync(join(home, 'project', 'file-7'), 'x')
    at(join(home, 'project', 'file-7'), now - 60_000)
    assert.equal(await watchdog.newestWrite(home, now), now - 60_000)
  })
})
