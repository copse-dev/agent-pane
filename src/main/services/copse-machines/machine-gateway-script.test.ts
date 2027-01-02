import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, isIP, type Server, type Socket } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { runInNewContext } from 'node:vm'
import { GATEWAY_ADDRESS_CHECK, MACHINE_GATEWAY_SCRIPT } from './machine-gateway-script.ts'

/**
 * The gateway script, run as the gateway container runs it, against loopback.
 * Every admitted target here would be a private address, so what is proven is
 * the refusals (the allowlist, address literals, private resolutions, plain
 * HTTP, clients other than the worker) and the SSH forward; the admitted path
 * is proven against real Docker in `docker-machines.integration.test.ts`.
 */

interface Gateway {
  child: ChildProcess
  proxyPort: number
  sshPort: number
  events: Array<Record<string, unknown>>
  /** Resolves once an event matching `match` has been logged. */
  logged: (match: (event: Record<string, unknown>) => boolean) => Promise<void>
}

function startEcho(): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((socket) => socket.pipe(socket))
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({ server, port: typeof address === 'object' && address !== null ? address.port : 0 })
    })
  })
}

function startGateway(
  dir: string,
  workerName: string,
  sshTarget: number,
  rules: string[],
  options: { rulesFile?: string; preload?: string } = {},
): Promise<Gateway> {
  const script = join(dir, 'gateway.cjs')
  const rulesFile = options.rulesFile ?? join(dir, `egress-${workerName}.json`)
  writeFileSync(script, MACHINE_GATEWAY_SCRIPT)
  writeFileSync(rulesFile, JSON.stringify(rules))
  const preload = options.preload === undefined ? [] : ['--require', options.preload]
  const child = spawn(process.execPath, [...preload, script], {
    env: {
      ...process.env,
      COPSE_EGRESS_RULES: rulesFile,
      COPSE_SSH_LISTEN: '0',
      COPSE_PROXY_LISTEN: '0',
      COPSE_SSH_TARGET: `${workerName}:${String(sshTarget)}`,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const events: Array<Record<string, unknown>> = []
  const waiting: Array<{ match: (event: Record<string, unknown>) => boolean; done: () => void }> =
    []
  const logged = (match: (event: Record<string, unknown>) => boolean): Promise<void> =>
    events.some(match) ? Promise.resolve() : new Promise((done) => waiting.push({ match, done }))
  return new Promise((resolve, reject) => {
    let proxyPort = 0
    let sshPort = 0
    child.once('error', reject)
    createInterface({ input: child.stdout }).on('line', (line) => {
      const parsed: unknown = JSON.parse(line)
      if (typeof parsed !== 'object' || parsed === null) return
      const event = Object.fromEntries(Object.entries(parsed))
      events.push(event)
      for (const entry of waiting.filter((candidate) => candidate.match(event))) entry.done()
      if (typeof event['proxy'] === 'number') proxyPort = event['proxy']
      if (typeof event['ssh'] === 'number') sshPort = event['ssh']
      if (proxyPort !== 0 && sshPort !== 0) resolve({ child, proxyPort, sshPort, events, logged })
    })
  })
}

/**
 * A preload for the gateway that stands in for public DNS: `*.public.test`
 * resolves to a documentation address the gateway treats as public, and a
 * dial to that address reaches the local echo server instead.
 */
function writePublicDnsPreload(dir: string, echoPort: number): string {
  const file = join(dir, 'public-dns.cjs')
  writeFileSync(
    file,
    `const dns = require('node:dns')
const net = require('node:net')
const PUBLIC = '${PUBLIC_ADDRESS}'
const lookup = dns.lookup
dns.lookup = (host, options, callback) =>
  host.endsWith('.public.test')
    ? callback(null, [{ address: PUBLIC, family: 4 }])
    : lookup(host, options, callback)
const connect = net.connect
net.connect = (options) =>
  options.host === PUBLIC ? connect({ host: '127.0.0.1', port: ${String(echoPort)} }) : connect(options)
`,
  )
  return file
}

const PUBLIC_ADDRESS = '93.184.215.14'

/** Open a tunnel through the proxy and resolve once it is established. */
function openTunnel(port: number, target: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('error', reject)
    socket.once('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').startsWith('HTTP/1.1 200')) resolve(socket)
      else reject(new Error(chunk.toString('utf8')))
    })
    socket.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`)
  })
}

/** Write `text` through an open tunnel and resolve with the echo. */
function echoThrough(socket: Socket, text: string): Promise<string> {
  return new Promise((resolve) => {
    socket.once('data', (chunk: Buffer) => {
      resolve(chunk.toString('utf8'))
    })
    socket.write(text)
  })
}

/** Send `request` to the proxy and read until it closes. */
function ask(port: number, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    let answer = ''
    socket.on('data', (chunk: Buffer) => {
      answer += chunk.toString('utf8')
    })
    socket.on('close', () => {
      resolve(answer)
    })
    // A gateway that turns the client away may reset the connection before
    // or while the request is written: it answered what came before.
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET' || error.code === 'EPIPE') resolve(answer)
      else reject(error)
    })
    socket.write(request)
  })
}

describe('machine gateway', () => {
  const dir = mkdtempSync(join(tmpdir(), 'copse-gateway-'))
  let echo: { server: Server; port: number }
  let gateway: Gateway
  let stranger: Gateway

  before(async () => {
    echo = await startEcho()
    gateway = await startGateway(dir, 'localhost', echo.port, [
      `localhost:${String(echo.port)}`,
      'example.com:443',
    ])
    stranger = await startGateway(dir, 'worker.invalid', echo.port, ['example.com:443'])
  })

  after(() => {
    gateway.child.kill()
    stranger.child.kill()
    echo.server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses a target no rule names', async () => {
    const answer = await ask(
      gateway.proxyPort,
      'CONNECT example.org:443 HTTP/1.1\r\nHost: example.org:443\r\n\r\n',
    )
    assert.match(answer, /^HTTP\/1.1 403/)
    assert.match(answer, /allowlist/)
  })

  it('refuses an address literal even on a port a rule names', async () => {
    const answer = await ask(
      gateway.proxyPort,
      `CONNECT 127.0.0.1:${String(echo.port)} HTTP/1.1\r\n\r\n`,
    )
    assert.match(answer, /^HTTP\/1.1 403/)
    assert.match(answer, /only names/)
  })

  it('refuses an allowed name that resolves to a local address', async () => {
    const answer = await ask(
      gateway.proxyPort,
      `CONNECT localhost:${String(echo.port)} HTTP/1.1\r\n\r\n`,
    )
    assert.match(answer, /^HTTP\/1.1 403/)
    assert.match(answer, /private or local/)
  })

  it('refuses plain HTTP', async () => {
    const answer = await ask(
      gateway.proxyPort,
      'GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n',
    )
    assert.match(answer, /^HTTP\/1.1 405/)
  })

  it('logs each refusal for the app to read', async () => {
    await ask(gateway.proxyPort, 'CONNECT example.net:443 HTTP/1.1\r\n\r\n')
    await gateway.logged(
      (event) =>
        event['kind'] === 'refused' &&
        event['target'] === 'example.net:443' &&
        event['reason'] === "not on this machine's allowlist",
    )
  })

  it('serves only the worker, not other clients on the gateway networks', async () => {
    const answer = await ask(stranger.proxyPort, 'CONNECT example.com:443 HTTP/1.1\r\n\r\n')
    assert.equal(answer, '')
  })

  it('forwards SSH to the worker', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(gateway.sshPort, '127.0.0.1')
      socket.once('data', (chunk: Buffer) => {
        resolve(chunk.toString('utf8'))
        socket.destroy()
      })
      socket.on('error', reject)
      socket.write('SSH-2.0-test\r\n')
    })
    assert.equal(reply, 'SSH-2.0-test\r\n')
  })

  it('closes an open tunnel when a reload removes its destination, and keeps the rest', async () => {
    const rulesFile = join(dir, 'egress-reload.json')
    const reloading = await startGateway(
      dir,
      'localhost',
      echo.port,
      ['gone.public.test:443', 'kept.public.test:443'],
      { rulesFile, preload: writePublicDnsPreload(dir, echo.port) },
    )
    try {
      const gone = await openTunnel(reloading.proxyPort, 'gone.public.test:443')
      const kept = await openTunnel(reloading.proxyPort, 'kept.public.test:443')
      assert.equal(await echoThrough(gone, 'before'), 'before')

      const closed = new Promise<void>((resolve) => {
        gone.once('close', () => {
          resolve()
        })
      })
      writeFileSync(rulesFile, JSON.stringify(['kept.public.test:443']))
      reloading.child.kill('SIGHUP')
      await reloading.logged(
        (event) => event['kind'] === 'closed' && event['target'] === 'gone.public.test:443',
      )
      await closed
      assert.equal(await echoThrough(kept, 'after'), 'after')
      kept.destroy()

      const answer = await ask(reloading.proxyPort, 'CONNECT gone.public.test:443 HTTP/1.1\r\n\r\n')
      assert.match(answer, /^HTTP\/1.1 403/)
    } finally {
      reloading.child.kill()
    }
  })
})

/** A non-loopback IPv4 address of this computer, to stand in for the worker's network. */
const sharedAddress = Object.values(networkInterfaces())
  .flatMap((entries) => entries ?? [])
  .find((entry) => !entry.internal && entry.family === 'IPv4')?.address

describe(
  'machine gateway SSH from the worker network',
  { skip: sharedAddress === undefined },
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-gateway-shared-'))
    let echo: { server: Server; port: number }
    let gateway: Gateway

    before(async () => {
      echo = await startEcho()
      // The worker is on the gateway's own network here, as the worker's network is in a machine.
      gateway = await startGateway(dir, sharedAddress ?? '', echo.port, [])
    })

    after(() => {
      gateway.child.kill()
      echo.server.close()
      rmSync(dir, { recursive: true, force: true })
    })

    it('refuses SSH arriving on the network it shares with the worker', async () => {
      const reply = await new Promise<string>((resolve) => {
        const socket = connect(gateway.sshPort, sharedAddress ?? '')
        let answer = ''
        socket.on('data', (chunk: Buffer) => {
          answer += chunk.toString('utf8')
        })
        socket.on('close', () => {
          resolve(answer)
        })
        socket.on('error', () => {})
        socket.write('SSH-2.0-test\r\n')
      })
      assert.equal(reply, '')
      await gateway.logged((event) => event['kind'] === 'refused-ssh-client')
    })
  },
)

describe('machine gateway without its worker', () => {
  it('stops, exiting 0 so the container stays stopped, once the worker has been gone three checks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'copse-gateway-alone-'))
    try {
      const script = join(dir, 'gateway.cjs')
      writeFileSync(script, MACHINE_GATEWAY_SCRIPT)
      writeFileSync(join(dir, 'egress.json'), '[]')
      const child = spawn(process.execPath, [script], {
        env: {
          ...process.env,
          COPSE_EGRESS_RULES: join(dir, 'egress.json'),
          COPSE_SSH_LISTEN: '0',
          COPSE_PROXY_LISTEN: '0',
          COPSE_SSH_TARGET: 'worker.invalid:22',
          COPSE_WORKER_CHECK_MS: '10',
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      const lines: string[] = []
      createInterface({ input: child.stdout }).on('line', (line) => lines.push(line))
      const code = await new Promise<number | null>((resolve) => {
        child.on('exit', (exitCode) => {
          resolve(exitCode)
        })
      })
      assert.equal(code, 0)
      assert.ok(
        lines.some((line) => line.includes('"kind":"stopping"') && line.includes('worker gone')),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** Which of `addresses` the gateway's own check refuses, run as the script runs it. */
function blocked(addresses: string[]): Record<string, boolean> {
  const answers: unknown = JSON.parse(
    String(
      runInNewContext(`${GATEWAY_ADDRESS_CHECK}\nJSON.stringify(addresses.map(addressBlocked))`, {
        net: { isIP },
        addresses,
      }),
    ),
  )
  assert.ok(Array.isArray(answers))
  return Object.fromEntries(addresses.map((address, index) => [address, answers[index] === true]))
}

describe('machine gateway address check', () => {
  it('refuses loopback and private IPv4 however IPv6 spells it', () => {
    const addresses = [
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:7f00:1',
      '::FFFF:7F00:1',
      '::ffff:a00:1',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::127.0.0.1',
      '::7f00:1',
      '64:ff9b::7f00:1',
      '64:ff9b::a9fe:a9fe',
      '2002:7f00:1::',
      '2002:c0a8:101::1',
    ]
    assert.deepEqual(blocked(addresses), Object.fromEntries(addresses.map((a) => [a, true])))
  })

  it('refuses local IPv6 ranges in any spelling', () => {
    const addresses = [
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      'fc00::1',
      'fd00:ec2::254',
      'fe80::1',
      'fe80::1%eth0',
      'febf::1',
      'ff02::1',
      'not-an-address',
      '10.0.0.1',
      '127.0.0.1',
    ]
    assert.deepEqual(blocked(addresses), Object.fromEntries(addresses.map((a) => [a, true])))
  })

  it('admits public addresses, including public IPv4 carried in IPv6', () => {
    const addresses = [
      '8.8.8.8',
      '::ffff:8.8.8.8',
      '::ffff:808:808',
      '64:ff9b::808:808',
      '2002:808:808::1',
      '2606:4700:4700::1111',
      '2001:db8:0:0:0:0:0:1',
      'fc0::1',
    ]
    assert.deepEqual(blocked(addresses), Object.fromEntries(addresses.map((a) => [a, false])))
  })
})
