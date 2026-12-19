/**
 * The worker container's main process (`docs/plans/harness-worker-roadmap.md`,
 * R8 step 3), as the script the worker runs under Docker's `--init`. It starts
 * `sshd` and holds the machine's limits on the machine itself, so they hold
 * with the laptop closed:
 *
 * - **Lifetime.** At `COPSE_ENDS_AT` (epoch milliseconds) it stops whatever is
 *   running. This is the cap: nothing on the machine can move it.
 * - **Idle.** With no SSH connection from the gateway open and nothing written
 *   under the R3 worker's home for `COPSE_IDLE_MINUTES`, the machine stops.
 *   This is best-effort: agent commands run as the same user as the R3 worker,
 *   so something they leave running can keep the machine from going idle.
 *
 * Stopping is exiting 0 after `sshd`, which the container's `on-failure`
 * restart policy leaves stopped; `sshd` dying on its own exits 1 and is
 * restarted. Each decision is one JSON line on stderr, in the container log.
 *
 * Kept as a string, dependency-free, so the image needs nothing but Node.
 * Required rather than run, it only exports its decisions, for the tests.
 */
export const MACHINE_WATCHDOG_SCRIPT = String.raw`'use strict'
const { spawn } = require('node:child_process')
const dns = require('node:dns')
const fs = require('node:fs')
const path = require('node:path')

const IDLE_MS =
  Number(process.env.COPSE_IDLE_MS || 0) ||
  Math.max(1, Number(process.env.COPSE_IDLE_MINUTES || 240)) * 60_000
const ENDS_AT = Number(process.env.COPSE_ENDS_AT || 0)
const CHECK_MS = Number(process.env.COPSE_WATCHDOG_CHECK_MS || 60_000)
const SSHD_BIN = process.env.COPSE_SSHD_BIN || '/usr/sbin/sshd'
const SSHD_CONFIG = '/etc/copse/sshd_config'
/** The R3 worker's home on the machine: its store, worktrees and turn host. */
const ACTIVITY_ROOT = '/home/copse/.copse'
/**
 * Touched every few seconds by a live R3 turn host (turn-host/host-lock.ts), in
 * the R3 worker's shared profile (ssh-worker-remote.ts: WORKER_HOME, profileDir).
 */
const HEARTBEATS = ['worker/profile/user-data/turn-host/host.pid']
/** The gateway's name on the machine's network (MACHINE_GATEWAY_ALIAS). */
const GATEWAY_NAME = 'gateway'
const SSH_PORT = 22
/** Trees rewritten in bulk by installs and builds, walked last if at all. */
const SKIPPED_DIRS = new Set(['node_modules', '.git'])

function log(event) {
  process.stderr.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n')
}

/** An address as /proc/net/tcp{,6} writes it (hex, each 32-bit word little-endian). */
function procAddress(hex) {
  const words = hex.match(/.{8}/g) || []
  const bytes = []
  for (const word of words) {
    for (let i = 6; i >= 0; i -= 2) bytes.push(parseInt(word.slice(i, i + 2), 16))
  }
  if (bytes.length === 4) return bytes.join('.')
  if (bytes.length !== 16) return ''
  const mapped = bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 255 && bytes[11] === 255
  if (mapped) return bytes.slice(12).join('.')
  const groups = []
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16))
  return groups.join(':')
}

/** Remote addresses of the established TCP connections to local port 'port', from /proc/net/tcp text. */
function connectedClients(text, port) {
  const clients = []
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 4 || fields[3] !== '01') continue
    const [, localPort = ''] = fields[1].split(':')
    if (parseInt(localPort, 16) !== port) continue
    const [remote = ''] = fields[2].split(':')
    clients.push(procAddress(remote))
  }
  return clients
}

/**
 * Whether the gateway holds an SSH connection open: the user's, or a turn's.
 * Connections from anywhere else (the machine connecting to itself) do not count.
 */
async function gatewayConnected() {
  let gateway = []
  try {
    gateway = (await dns.promises.lookup(GATEWAY_NAME, { all: true })).map((entry) =>
      entry.address.replace(/^::ffff:/, ''),
    )
  } catch {
    return false
  }
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = ''
    try {
      text = await fs.promises.readFile(file, 'utf8')
    } catch {
      continue
    }
    if (connectedClients(text, SSH_PORT).some((client) => gateway.includes(client))) return true
  }
  return false
}

/**
 * The newest modification time under 'root' that is not in the future (a
 * future time is set by hand, not written), bounded in entries looked at. The
 * turn host's heartbeat is looked at first, then the tree breadth first,
 * skipping dependency and Git trees, so a large checkout cannot use the budget
 * up before the worker's own files are reached.
 */
async function newestWrite(root, now, budget = 20_000) {
  let newest = 0
  const seen = (stat) => {
    if (stat.mtimeMs > newest && stat.mtimeMs <= now) newest = stat.mtimeMs
  }
  for (const heartbeat of HEARTBEATS) {
    try {
      seen(await fs.promises.lstat(path.join(root, heartbeat)))
    } catch {}
  }
  const queue = [root]
  while (queue.length > 0 && budget > 0) {
    const dir = queue.shift()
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
        seen(await fs.promises.lstat(full))
        if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) queue.push(full)
      } catch {}
    }
  }
  return newest
}

/**
 * One check: the lifetime first, whatever else holds; then the machine is
 * active now if the gateway is connected, or as of its newest write.
 */
function decide({ now, endsAt, idleMs, lastActive, connected, wrote }) {
  if (endsAt > 0 && now >= endsAt) return { lastActive, stop: 'lifetime' }
  let active = lastActive
  if (connected) active = now
  if (wrote > active && wrote <= now) active = wrote
  return { lastActive: active, stop: now - active >= idleMs ? 'idle' : null }
}

function main() {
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
      const next = decide({
        now,
        endsAt: ENDS_AT,
        idleMs: IDLE_MS,
        lastActive,
        connected: await gatewayConnected(),
        wrote: await newestWrite(ACTIVITY_ROOT, now),
      })
      lastActive = next.lastActive
      if (next.stop) stop(next.stop)
    } finally {
      checking = false
    }
  }

  process.on('SIGTERM', () => stop('signal'))
  log({ kind: 'watching', idleMs: IDLE_MS, endsAt: ENDS_AT })
  setInterval(() => void check(), CHECK_MS).unref()
  void check()
}

if (require.main === module) main()
else module.exports = { connectedClients, decide, newestWrite }
`
