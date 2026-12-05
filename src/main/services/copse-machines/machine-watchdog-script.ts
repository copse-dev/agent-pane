/**
 * The worker container's first process (`docs/plans/harness-worker-roadmap.md`,
 * R8 step 3), as the script the worker runs. It starts `sshd` and holds the
 * machine's limits on the machine itself, so they hold with the laptop closed:
 *
 * - **Idle.** With no SSH connection open and nothing written under the R3
 *   worker's home for `COPSE_IDLE_MINUTES`, the machine stops.
 * - **Lifetime.** At `COPSE_ENDS_AT` (epoch milliseconds) it stops whatever is
 *   running. The app tears a machine past its lifetime down when it next looks.
 *
 * Stopping is exiting 0 after `sshd`, which the container's `on-failure`
 * restart policy leaves stopped; `sshd` dying on its own exits 1 and is
 * restarted. Each decision is one JSON line on stderr, in the container log.
 *
 * Kept as a string, dependency-free, so the image needs nothing but Node.
 */
export const MACHINE_WATCHDOG_SCRIPT = String.raw`'use strict'
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const IDLE_MS =
  Number(process.env.COPSE_IDLE_MS || 0) ||
  Math.max(1, Number(process.env.COPSE_IDLE_MINUTES || 240)) * 60_000
const ENDS_AT = Number(process.env.COPSE_ENDS_AT || 0)
const CHECK_MS = Number(process.env.COPSE_WATCHDOG_CHECK_MS || 60_000)
const ACTIVITY_ROOT = process.env.COPSE_ACTIVITY_ROOT || '/home/copse/.copse'
const SSHD_CONFIG = process.env.COPSE_SSHD_CONFIG || '/etc/copse/sshd_config'
const SSHD_BIN = process.env.COPSE_SSHD_BIN || '/usr/sbin/sshd'
const SSH_PORT_HEX =
  ':' + Number(process.env.COPSE_WATCHDOG_SSH_PORT || 22).toString(16).toUpperCase().padStart(4, '0')

function log(event) {
  process.stderr.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n')
}

/** Whether any TCP connection to port 22 is established, from /proc. */
async function sshConnected() {
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = ''
    try {
      text = await fs.promises.readFile(file, 'utf8')
    } catch {
      continue
    }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/)
      if (fields.length > 3 && fields[1].toUpperCase().endsWith(SSH_PORT_HEX) && fields[3] === '01') {
        return true
      }
    }
  }
  return false
}

/** The newest modification time under the worker's home, bounded in files walked. */
async function newestWrite(root) {
  let newest = 0
  let budget = 20_000
  const stack = [root]
  while (stack.length > 0 && budget > 0) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (--budget <= 0) break
      const full = path.join(dir, entry.name)
      try {
        const stat = await fs.promises.lstat(full)
        if (stat.mtimeMs > newest) newest = stat.mtimeMs
        if (entry.isDirectory()) stack.push(full)
      } catch {}
    }
  }
  return newest
}

let lastActive = Date.now()
let stopping = false

const sshd = spawn(SSHD_BIN, ['-D', '-e', '-f', SSHD_CONFIG], { stdio: 'inherit' })
sshd.on('exit', (code, signal) => {
  if (stopping) {
    process.exit(0)
  }
  log({ kind: 'sshd-exited', code, signal })
  process.exit(1)
})

function stop(reason) {
  if (stopping) return
  stopping = true
  log({ kind: 'stopping', reason })
  sshd.kill('SIGTERM')
}

let checking = false
async function check() {
  if (checking || stopping) return
  checking = true
  try {
    const now = Date.now()
    if (ENDS_AT > 0 && now >= ENDS_AT) return stop('lifetime')
    if (await sshConnected()) lastActive = now
    const wrote = await newestWrite(ACTIVITY_ROOT)
    if (wrote > lastActive) lastActive = Math.min(wrote, now)
    if (now - lastActive >= IDLE_MS) stop('idle')
  } finally {
    checking = false
  }
}

process.on('SIGTERM', () => stop('signal'))
log({ kind: 'watching', idleMs: IDLE_MS, endsAt: ENDS_AT })
setInterval(() => void check(), CHECK_MS).unref()
void check()
`
