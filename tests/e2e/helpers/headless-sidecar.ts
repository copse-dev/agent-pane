import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { browser } from '@wdio/globals'
import { API_PROTOCOL_VERSION } from '../../../src/shared/api-protocol.mts'

/**
 * The desktop shell's sidecar without the shell (`TAURI_SHELL` unset): main in
 * client-only mode on plain Node, reached as the shell's webview reaches it, over
 * the loopback WebSocket with the per-launch token
 * (`docs/plans/desktop-shell-client.md`, step 3). Built by `pnpm build:servo`.
 */
export const SIDECAR_ENTRY = join(process.cwd(), 'dist/sidecar/index.js')

export interface HeadlessSidecar {
  readonly process: ChildProcess
  /** Everything it wrote, stdout and stderr together. */
  output(): string
  exited(): boolean
  /** Settles with its exit code once it has exited. */
  exit: Promise<number | null>
}

/** Start the sidecar on the e2e profile this worker's environment names. */
export function startHeadlessSidecar(endpointFile: string): HeadlessSidecar {
  if (!existsSync(SIDECAR_ENTRY)) {
    throw new Error(`${SIDECAR_ENTRY} is missing: build it with \`pnpm build:servo\``)
  }
  // No shell: the sidecar logs what it would ask of one.
  const { TAURI_SHELL: _shell, ...env } = process.env
  const child = spawn(process.execPath, [SIDECAR_ENTRY], {
    env: { ...env, COPSE_SIDECAR_ENDPOINT_FILE: endpointFile },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()))
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()))
  const exit = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => {
      resolve(code)
    })
  })
  return {
    process: child,
    output: () => output,
    exited: () => child.exitCode !== null || child.signalCode !== null,
    exit,
  }
}

/** The renderer's end of the sidecar's WebSocket, for window 1. */
export interface SidecarRenderer {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  close(): void
}

const endpointSchema = (value: unknown): { port: number; token: string } => {
  if (typeof value !== 'object' || value === null) throw new Error('bad endpoint file')
  const port: unknown = Reflect.get(value, 'port')
  const token: unknown = Reflect.get(value, 'token')
  if (typeof port !== 'number' || typeof token !== 'string') throw new Error('bad endpoint file')
  return { port, token }
}

function frameOf(data: unknown): Record<string, unknown> {
  const value: unknown = JSON.parse(String(data))
  if (typeof value !== 'object' || value === null) return {}
  return Object.fromEntries(Object.entries(value))
}

/** One attempt to authenticate as window 1; null when the sidecar is not ready for it yet. */
function tryConnect(endpoint: { port: number; token: string }): Promise<WebSocket | null> {
  const socket = new WebSocket(
    `ws://127.0.0.1:${String(endpoint.port)}/`,
    `copse.auth.${endpoint.token}`,
  )
  return new Promise((resolve) => {
    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          t: 'hello',
          winId: 1,
          token: endpoint.token,
          protocolVersion: API_PROTOCOL_VERSION,
        }),
      )
    })
    socket.addEventListener('message', (event) => {
      if (frameOf(event.data)['t'] === 'hello-ok') resolve(socket)
    })
    socket.addEventListener('close', () => {
      resolve(null)
    })
  })
}

/** Connect as the webview would, once the sidecar has written its endpoint and made window 1. */
export async function connectSidecarRenderer(
  sidecar: HeadlessSidecar,
  endpointFile: string,
  timeoutMs = 90_000,
): Promise<SidecarRenderer> {
  const connected: { socket?: WebSocket } = {}
  await browser.waitUntil(
    async () => {
      if (sidecar.exited()) throw new Error(`the sidecar exited:\n${sidecar.output()}`)
      if (!existsSync(endpointFile)) return false
      const socket = await tryConnect(
        endpointSchema(JSON.parse(readFileSync(endpointFile, 'utf8'))),
      )
      if (socket !== null) connected.socket = socket
      return socket !== null
    },
    {
      timeout: timeoutMs,
      interval: 500,
      timeoutMsg: 'could not connect to the sidecar as window 1',
    },
  )
  if (!connected.socket) throw new Error('could not connect to the sidecar as window 1')
  return renderer(connected.socket)
}

function renderer(socket: WebSocket): SidecarRenderer {
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  socket.addEventListener('message', (event) => {
    const frame = frameOf(event.data)
    const id = frame['id']
    if (frame['t'] !== 'result' || typeof id !== 'number') return
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    if (frame['ok'] === true) entry.resolve(frame['value'])
    else entry.reject(new Error(String(frame['error'])))
  })
  socket.addEventListener('close', () => {
    for (const entry of pending.values()) entry.reject(new Error('the sidecar closed the socket'))
    pending.clear()
  })
  return {
    invoke(channel, ...args): Promise<unknown> {
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        socket.send(JSON.stringify({ t: 'invoke', id, channel, args }))
      })
    },
    close(): void {
      socket.close()
    },
  }
}
