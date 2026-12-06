import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    mkdirSync(join(dir, 'home'))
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
        COPSE_ACTIVITY_ROOT: join(dir, 'home'),
        COPSE_WATCHDOG_SSH_PORT: '1',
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
