import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { MACHINE_GATEWAY_SCRIPT } from './machine-gateway-script.ts'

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
): Promise<Gateway> {
  const script = join(dir, 'gateway.cjs')
  const rulesFile = join(dir, `egress-${workerName}.json`)
  writeFileSync(script, MACHINE_GATEWAY_SCRIPT)
  writeFileSync(rulesFile, JSON.stringify(rules))
  const child = spawn(process.execPath, [script], {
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
    socket.on('error', reject)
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
})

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
