/**
 * The gateway of a Copse machine (`docs/plans/harness-worker-roadmap.md`, R8
 * steps 1 and 2), as the script the gateway container runs.
 *
 * A machine is two containers. The worker sits on an internal network with no
 * route out; the gateway sits on that network and the outside one, and does two
 * things:
 *
 * - **SSH in.** It forwards one port to the worker's `sshd`, which is how the
 *   app reaches the worker at all. Only from the outside network: the worker
 *   reaching itself through it is refused (R8 step 3's idle limit).
 * - **Egress out.** It is the worker's only proxy. A `CONNECT host:port` is
 *   admitted only when an allowlist rule names it, and never to a loopback,
 *   private, link-local or metadata address, whatever the rules say: the name
 *   is resolved here and the connection goes to the address that was checked,
 *   so a name cannot be pointed somewhere else between the check and the dial.
 *   Plain-HTTP requests are refused; everything the worker needs is TLS.
 *
 * The rules live in a file the app writes (`/etc/copse/egress.json`, a JSON
 * list of `host:port` and `*.suffix:port` strings, the container runs' grammar
 * in `egress-rules.ts`), reread on SIGHUP. A reload also closes the tunnels
 * already open to a destination the rules no longer name, so removing a rule
 * takes effect at once rather than when those connections end. Every refusal
 * is one JSON line on stdout, which the app reads back through `docker logs`.
 *
 * Kept as a string, dependency-free, so the image needs nothing but Node.
 */
/**
 * The gateway's check of a resolved address, part of `MACHINE_GATEWAY_SCRIPT`.
 * An IPv6 address is expanded to its eight hextets first, so an IPv4 address
 * embedded in it (IPv4-mapped `::ffff:7f00:1`, IPv4-compatible `::127.0.0.1`,
 * NAT64 `64:ff9b::/96`, 6to4 `2002::/16`) is checked as the IPv4 address it
 * reaches, however the resolver spelled it. Needs `net` in scope.
 */
export const GATEWAY_ADDRESS_CHECK = String.raw`function ipv4Blocked(address) {
  const parts = address.split('.').map(Number)
  const [a, b] = parts
  return (
    a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 192 && b === 0 && parts[2] === 0) ||
    (a === 198 && (b === 18 || b === 19)) || a >= 224
  )
}

// The eight 16-bit words of an IPv6 address, or null when it is not one.
function ipv6Hextets(address) {
  let text = address.toLowerCase()
  const zone = text.indexOf('%')
  if (zone !== -1) text = text.slice(0, zone)
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text)
  if (dotted) {
    const v4 = dotted.slice(2).map(Number)
    if (v4.some((part) => part > 255)) return null
    text = dotted[1] + ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16)
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const head = halves[0] === '' ? [] : halves[0].split(':')
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null
  const words = [...head, ...new Array(halves.length === 2 ? missing : 0).fill('0'), ...tail]
  if (words.some((word) => !/^[0-9a-f]{1,4}$/.test(word))) return null
  return words.map((word) => parseInt(word, 16))
}

// The IPv4 address an IPv6 address carries and reaches, or null.
function embeddedIpv4(words) {
  const zero = (from, to) => words.slice(from, to).every((word) => word === 0)
  const dotted = (high, low) => [high >> 8, high & 255, low >> 8, low & 255].join('.')
  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96 (which holds :: and ::1 too).
  if (zero(0, 5) && (words[5] === 0xffff || words[5] === 0)) return dotted(words[6], words[7])
  // NAT64, 64:ff9b::/96.
  if (words[0] === 0x64 && words[1] === 0xff9b && zero(2, 6)) return dotted(words[6], words[7])
  // 6to4, 2002:aabb:ccdd::/48.
  if (words[0] === 0x2002) return dotted(words[1], words[2])
  return null
}

function addressBlocked(address) {
  const family = net.isIP(address)
  if (family === 4) return ipv4Blocked(address)
  if (family !== 6) return true
  const words = ipv6Hextets(address)
  if (words === null) return true
  const v4 = embeddedIpv4(words)
  if (v4 !== null) return ipv4Blocked(v4)
  const first = words[0]
  return (
    // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8.
    (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00
  )
}`

export const MACHINE_GATEWAY_SCRIPT = String.raw`'use strict'
const net = require('node:net')
const dns = require('node:dns')
const os = require('node:os')
const fs = require('node:fs')

const RULES_FILE = process.env.COPSE_EGRESS_RULES || '/etc/copse/egress.json'
const SSH_LISTEN = Number(process.env.COPSE_SSH_LISTEN ?? 2222)
const SSH_TARGET = process.env.COPSE_SSH_TARGET || 'worker:22'
const PROXY_LISTEN = Number(process.env.COPSE_PROXY_LISTEN ?? 3128)
const HEADER_LIMIT = 16 * 1024
const WORKER_NAME = SSH_TARGET.split(':')[0]

function log(event) {
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n')
}

function parseRule(value) {
  const match = /^(\*\.)?([a-z0-9.-]+):(\d{1,5})$/i.exec(String(value).trim())
  if (!match) return null
  const port = Number(match[3])
  if (port < 1 || port > 65535) return null
  return { wildcard: match[1] !== undefined, host: match[2].toLowerCase(), port }
}

let rules = []
/** Read the rules file; an unreadable one admits nothing. */
function loadRules(done) {
  fs.readFile(RULES_FILE, 'utf8', (readError, text) => {
    try {
      if (readError) throw readError
      const raw = JSON.parse(text)
      rules = Array.isArray(raw) ? raw.map(parseRule).filter((rule) => rule !== null) : []
    } catch (error) {
      rules = []
      log({ kind: 'rules-unreadable', detail: String(error && error.message) })
    }
    log({ kind: 'rules', count: rules.length })
    closeDisallowedTunnels()
    if (done) done()
  })
}

function allowed(host, port) {
  const candidate = host.toLowerCase()
  return rules.some((rule) => {
    if (rule.port !== port) return false
    if (!rule.wildcard) return candidate === rule.host
    return candidate.length > rule.host.length + 1 && candidate.endsWith('.' + rule.host)
  })
}

/** Open tunnels, so a reload can close the ones its rules no longer admit. */
const tunnels = new Set()

function closeDisallowedTunnels() {
  for (const tunnel of tunnels) {
    if (allowed(tunnel.host, tunnel.port)) continue
    tunnels.delete(tunnel)
    log({ kind: 'closed', target: tunnel.target, reason: 'no longer on this machine\'s allowlist' })
    tunnel.socket.destroy()
    tunnel.upstream.destroy()
  }
}

${GATEWAY_ADDRESS_CHECK}
function refuse(socket, status, reason, target) {
  log({ kind: 'refused', target, reason })
  socket.end('HTTP/1.1 ' + status + '\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n' + reason + '\n')
}

function handleConnect(socket, target, rest) {
  const match = /^\[?([a-z0-9.:-]+?)\]?:(\d{1,5})$/i.exec(target)
  if (!match) return refuse(socket, '400 Bad Request', 'unreadable target', target)
  const host = match[1]
  const port = Number(match[2])
  if (net.isIP(host)) return refuse(socket, '403 Forbidden', 'addresses are not admitted, only names', target)
  if (!allowed(host, port)) return refuse(socket, '403 Forbidden', 'not on this machine\'s allowlist', target)
  dns.lookup(host, { all: true }, (error, addresses) => {
    if (error || !addresses || addresses.length === 0) {
      return refuse(socket, '502 Bad Gateway', 'name did not resolve', target)
    }
    if (addresses.some((entry) => addressBlocked(entry.address))) {
      return refuse(socket, '403 Forbidden', 'resolves to a private or local address', target)
    }
    const upstream = net.connect({ host: addresses[0].address, port })
    upstream.once('connect', () => {
      // The rules may have been reloaded while the name resolved and the dial ran.
      if (!allowed(host, port)) {
        upstream.destroy()
        return refuse(socket, '403 Forbidden', 'not on this machine\'s allowlist', target)
      }
      const tunnel = { host, port, target, socket, upstream }
      tunnels.add(tunnel)
      const forget = () => tunnels.delete(tunnel)
      socket.once('close', forget)
      upstream.once('close', forget)
      log({ kind: 'admitted', target })
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (rest.length > 0) upstream.write(rest)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    upstream.once('error', () => {
      if (!socket.destroyed) refuse(socket, '502 Bad Gateway', 'could not connect', target)
    })
    socket.once('error', () => upstream.destroy())
    socket.once('close', () => upstream.destroy())
  })
}

/** Only the worker may use the proxy: the gateway is on the outside network too. */
function fromWorker(socket, then) {
  dns.lookup(WORKER_NAME, { all: true }, (error, addresses) => {
    const remote = String(socket.remoteAddress || '').replace(/^::ffff:/, '')
    if (!error && addresses.some((entry) => entry.address === remote)) return then()
    log({ kind: 'refused-client', client: remote })
    socket.destroy()
  })
}

const proxy = net.createServer((socket) => {
  socket.on('error', () => {})
  fromWorker(socket, () => serveProxy(socket))
})

function serveProxy(socket) {
  let buffered = Buffer.alloc(0)
  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk])
    const end = buffered.indexOf('\r\n\r\n')
    if (end === -1) {
      if (buffered.length > HEADER_LIMIT) {
        socket.off('data', onData)
        refuse(socket, '431 Request Header Fields Too Large', 'header too long', '')
      }
      return
    }
    socket.off('data', onData)
    const head = buffered.subarray(0, end).toString('latin1')
    const rest = buffered.subarray(end + 4)
    const [method = '', target = ''] = head.split('\r\n')[0].split(' ')
    if (method.toUpperCase() !== 'CONNECT') {
      return refuse(socket, '405 Method Not Allowed', 'only CONNECT (TLS) is admitted', target)
    }
    handleConnect(socket, target, rest)
  }
  socket.on('data', onData)
}

const sshPort = SSH_TARGET.split(':')[1]
function ipv4Number(address) {
  const parts = String(address).split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null
  }
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0
}

/**
 * The gateway's own addresses on the network it shares with the worker: every
 * address of each interface whose IPv4 subnet holds a worker address. Loopback
 * is never shared, since nothing on the worker can reach it.
 */
function workerNetworkAddresses(workers) {
  const out = []
  for (const entries of Object.values(os.networkInterfaces())) {
    const shared = (entries || []).some((entry) => {
      if (entry.internal || (entry.family !== 'IPv4' && entry.family !== 4)) return false
      const mine = ipv4Number(entry.address)
      const mask = ipv4Number(entry.netmask)
      if (mine === null || mask === null) return false
      return workers.some((worker) => {
        const theirs = ipv4Number(worker)
        return theirs !== null && ((theirs & mask) >>> 0) === ((mine & mask) >>> 0)
      })
    })
    if (shared) for (const entry of entries) out.push(entry.address)
  }
  return out
}

/**
 * SSH comes in only the way Docker publishes it, on the outside network. A
 * connection arriving on the worker's network is the worker reaching itself
 * through the gateway, which would hold its idle limit off, so it is refused.
 */
function fromOutside(socket, then) {
  dns.lookup(WORKER_NAME, { all: true }, (error, addresses) => {
    if (socket.destroyed) return
    const local = String(socket.localAddress || '').replace(/^::ffff:/, '')
    const workers = error ? [] : addresses.map((entry) => entry.address.replace(/^::ffff:/, ''))
    if (workerNetworkAddresses(workers).includes(local)) {
      log({ kind: 'refused-ssh-client', client: String(socket.remoteAddress || '') })
      socket.destroy()
      return
    }
    then()
  })
}

function forwardSsh(socket) {
  const upstream = net.connect({ host: WORKER_NAME, port: Number(sshPort || 22) })
  socket.pipe(upstream)
  upstream.pipe(socket)
  const close = () => {
    socket.destroy()
    upstream.destroy()
  }
  socket.on('error', close)
  upstream.on('error', close)
}

const ssh = net.createServer((socket) => {
  socket.on('error', () => {})
  fromOutside(socket, () => forwardSsh(socket))
})

// A gateway outlives its worker for nothing: once the worker's name has not
// resolved for three checks in a row (it stopped, idle or at its lifetime),
// the gateway stops too.
const WORKER_CHECK_MS = Number(process.env.COPSE_WORKER_CHECK_MS || 60_000)
let workerMissing = 0
setInterval(() => {
  dns.lookup(WORKER_NAME, (error) => {
    workerMissing = error ? workerMissing + 1 : 0
    if (workerMissing >= 3) {
      log({ kind: 'stopping', reason: 'worker gone' })
      process.exit(0)
    }
  })
}, WORKER_CHECK_MS).unref()

process.on('SIGHUP', () => loadRules())
process.on('SIGTERM', () => process.exit(0))
loadRules(() => {
  proxy.listen(PROXY_LISTEN, '0.0.0.0', () => log({ kind: 'listening', proxy: proxy.address().port }))
  ssh.listen(SSH_LISTEN, '0.0.0.0', () => log({ kind: 'listening', ssh: ssh.address().port }))
})
`
