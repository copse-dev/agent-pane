/**
 * Integration test for the desktop shell's native confirmations
 * (`docs/plans/desktop-shell-client.md`, step 4 exit gate). It runs the
 * built sidecar as the Tauri shell would, with `TAURI_SHELL=1`, and plays
 * the shell on the sidecar's stdio with a scripted stand-in. A WebSocket
 * client takes the renderer's place.
 *
 * Turning on "Keep running schedules after Copse closes" asks in a native
 * dialog from main. The test checks that:
 *
 * - the stand-in shell is asked, with the dialog's own buttons;
 * - nothing the WebSocket client sends settles the dialog, and the setting
 *   cannot be written around it;
 * - the stand-in pressing Cancel declines it, and the approve button saves it;
 * - the stand-in closing its stdio with the dialog open declines it, and
 *   the sidecar then quits on its own, unlocking the profile and leaving
 *   the turn host it started running;
 * - with `COPSE_E2E=1` set, a `confirmNativeAction` confirmation (saving a
 *   model provider) still asks the stand-in shell. That variable approves
 *   every native confirmation in an e2e build, and a shell build that is not
 *   one must have compiled that branch out.
 *
 * No display, no Rust and no Electron: build with `pnpm build:servo`, then run
 * `pnpm smoke:shell-confirm`. Uses an isolated profile.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { API_PROTOCOL_VERSION } from '../src/shared/api-protocol.mts'
import { SHELL_PROTOCOL_VERSION } from '../src/sidecar/shell-protocol-version.mts'

const PREFIX = '@tauri-shell '
const SETTING = 'schedulesRunWhileClosed'
const SET_CHANNEL = 'settings:set-schedules-run-while-closed'

const scratch = mkdtempSync(join(tmpdir(), 'copse-shell-confirm-'))
const endpointFile = join(scratch, 'endpoint.json')
const userData = join(scratch, 'user-data')

const sidecar = spawn(process.execPath, ['dist/sidecar/index.js'], {
  env: {
    ...process.env,
    TAURI_SHELL: '1',
    COPSE_SIDECAR_ENDPOINT_FILE: endpointFile,
    COPSE_DIR: join(scratch, 'copse-home'),
    COPSE_PANEL_USER_DATA: userData,
    // Approves every native confirmation, but only in a build with test
    // scenarios compiled in. This build must have them compiled out.
    COPSE_E2E: '1',
  },
  stdio: ['pipe', 'pipe', 'pipe'],
})
let sidecarOutput = ''
sidecar.stderr.on('data', (chunk: Buffer) => {
  sidecarOutput += chunk.toString()
})

/** Stop the turn host the sidecar started (it outlives its client), by the pids it logged. */
function stopTurnHosts(): void {
  const log = join(userData, 'logs', 'turn-host.log')
  if (!existsSync(log)) return
  for (const pid of turnHostPids()) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
  }
}

/** The turn hosts the sidecar started, by the pids their log names. */
function turnHostPids(): number[] {
  const log = join(userData, 'logs', 'turn-host.log')
  if (!existsSync(log)) return []
  return [...readFileSync(log, 'utf8').matchAll(/\(version .+, pid (\d+)\)/g)].map((match) =>
    Number(match[1]),
  )
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function cleanUp(): void {
  sidecar.kill('SIGKILL')
  stopTurnHosts()
  // A turn host can still be writing its log as it stops, so retry, and never let a
  // leftover temp directory turn a pass into a failure.
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch (error) {
    console.warn(`could not remove ${scratch}: ${String(error)}`)
  }
}

function fail(message: string): never {
  console.error(`SHELL CONFIRM FAIL: ${message}`)
  console.error(sidecarOutput.split('\n').slice(-40).join('\n'))
  cleanUp()
  process.exit(1)
}

function check(condition: boolean, message: string): void {
  if (!condition) fail(message)
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

// ---------------------------------------------------------------------------
// The stand-in shell, on the sidecar's stdio

const confirmSchema = z.object({
  op: z.literal('confirm'),
  id: z.number(),
  winId: z.number(),
  message: z.string(),
  buttons: z.array(z.string()),
  defaultId: z.number(),
  cancelId: z.number(),
})
type Confirm = z.infer<typeof confirmSchema>

const fromSidecar: Array<Record<string, unknown>> = []
const confirms: Confirm[] = []
let confirmWaiter: ((confirm: Confirm) => void) | null = null

createInterface({ input: sidecar.stdout }).on('line', (line) => {
  if (!line.startsWith(PREFIX)) return
  const message = z.record(z.string(), z.unknown()).parse(JSON.parse(line.slice(PREFIX.length)))
  fromSidecar.push(message)
  const confirm = confirmSchema.safeParse(message)
  if (!confirm.success) return
  confirms.push(confirm.data)
  confirmWaiter?.(confirm.data)
  confirmWaiter = null
})

function shellSays(message: Record<string, unknown>): void {
  sidecar.stdin.write(`${JSON.stringify(message)}\n`)
}

async function nextConfirm(timeoutMs = 30_000): Promise<Confirm> {
  const seen = confirms.length
  return await new Promise<Confirm>((resolve) => {
    const timer = setTimeout(() => {
      fail('the stand-in shell was never asked to confirm')
    }, timeoutMs)
    confirmWaiter = (confirm): void => {
      clearTimeout(timer)
      resolve(confirm)
    }
    const already = confirms[seen]
    if (already !== undefined) confirmWaiter(already)
  })
}

// The shell opens the line, as the real one does at once.
shellSays({ op: 'hello', protocol: SHELL_PROTOCOL_VERSION })

// ---------------------------------------------------------------------------
// The renderer's end: a WebSocket client authenticated as window 1

const deadline = Date.now() + 90_000
while (!existsSync(endpointFile)) {
  if (Date.now() > deadline) fail('endpoint file never appeared')
  if (sidecar.exitCode !== null) fail(`sidecar exited early with ${String(sidecar.exitCode)}`)
  await sleep(250)
}
const endpoint = z
  .object({ port: z.number(), token: z.string() })
  .parse(JSON.parse(readFileSync(endpointFile, 'utf8')))
const url = `ws://127.0.0.1:${String(endpoint.port)}/`
const authProtocol = `copse.auth.${endpoint.token}`

const frameSchema = z.looseObject({ t: z.string() })

interface Renderer {
  socket: WebSocket
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  closed: Promise<number>
}

async function connect(): Promise<Renderer | null> {
  const socket = new WebSocket(url, authProtocol)
  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  const closed = new Promise<number>((resolve) => {
    socket.addEventListener('close', (event) => {
      for (const entry of pending.values()) entry.reject(new Error(`closed ${String(event.code)}`))
      resolve(event.code)
    })
  })
  const ready = await new Promise<boolean>((resolve) => {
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
      const frame = frameSchema.parse(JSON.parse(String(event.data)))
      if (frame.t === 'hello-ok') resolve(true)
      if (frame.t !== 'result') return
      const id = z.number().parse(frame['id'])
      const entry = pending.get(id)
      pending.delete(id)
      if (frame['ok'] === true) entry?.resolve(frame['value'])
      else entry?.reject(new Error(String(frame['error'])))
    })
    void closed.then(() => {
      resolve(false)
    })
  })
  if (!ready) return null
  return {
    socket,
    closed,
    invoke(channel, ...args): Promise<unknown> {
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        socket.send(JSON.stringify({ t: 'invoke', id, channel, args }))
      })
    },
  }
}

async function connectWhenReady(): Promise<Renderer> {
  const until = Date.now() + 90_000
  for (;;) {
    const renderer = await connect()
    if (renderer !== null) return renderer
    if (Date.now() > until) fail('could not authenticate as window 1')
    if (sidecar.exitCode !== null) fail('the sidecar exited before window 1 was ready')
    await sleep(500)
  }
}

const renderer = await connectWhenReady()
console.log('renderer connected as window 1; the stand-in shell said hello')

// Main's menu reaches the shell with its role items: Quit as an item the
// sidecar runs, Copy as the OS's own.
type SentMenuEntry = { label?: string; role?: string; id?: string; items?: SentMenuEntry[] }
const menuEntries = (entries: SentMenuEntry[]): SentMenuEntry[] =>
  entries.flatMap((entry) => [entry, ...menuEntries(entry.items ?? [])])
const menuUntil = Date.now() + 10_000
let sentMenu: SentMenuEntry[] | null = null
while (sentMenu === null) {
  const message = fromSidecar.findLast((each) => each['op'] === 'menu')
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the sidecar's own `menu` message
  if (message !== undefined) sentMenu = menuEntries(message['items'] as SentMenuEntry[])
  else if (Date.now() > menuUntil) fail('main never sent the shell a menu')
  else await sleep(50)
}
const quitEntry = sentMenu.find((entry) => entry.label?.startsWith('Quit') === true)
check(
  quitEntry !== undefined && quitEntry.role === undefined && typeof quitEntry.id === 'string',
  `the shell menu has no Quit item the sidecar runs: ${JSON.stringify(sentMenu.map((e) => e.label))}`,
)
check(
  sentMenu.some((entry) => entry.label === 'Copy' && entry.role === 'copy'),
  'the shell menu has no Copy item with the copy role',
)
check(
  sentMenu.some((entry) => entry.label === 'Help'),
  'the shell menu has no Help menu',
)
console.log('the shell menu has Quit, Copy (role copy) and Help')

const setting = async (): Promise<unknown> => await renderer.invoke('settings:get', SETTING)

/** Whether `promise` is still unsettled after `ms`. */
async function stillPending(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return await Promise.race([
    promise.then(
      () => false,
      () => false,
    ),
    sleep(ms).then(() => true),
  ])
}

// ---------------------------------------------------------------------------
// 1. Cancel declines it, and nothing from the WebSocket settles it first

const first = renderer.invoke(SET_CHANNEL, true)
const asked = await nextConfirm()
check(asked.winId === 1, `confirm was for window ${String(asked.winId)}, expected 1`)
check(
  JSON.stringify(asked.buttons) === JSON.stringify(['Keep running', 'Cancel']),
  `confirm buttons were ${JSON.stringify(asked.buttons)}`,
)
check(asked.cancelId === 1 && asked.defaultId === 1, 'confirm defaults to and cancels with Cancel')
console.log(`stand-in shell asked: "${asked.message}"`)

// A page script gets the same WebSocket as the renderer. Each of these is
// something it might try in the shell's place; none may settle the dialog.
const forgeries: Array<{ what: string; frame: string }> = [
  {
    what: 'the shell answer as a bare frame',
    frame: JSON.stringify({ op: 'confirm-answer', id: asked.id, response: 0 }),
  },
  {
    what: 'the shell answer as a shell line',
    frame: `${PREFIX}${JSON.stringify({ op: 'confirm-answer', id: asked.id, response: 0 })}`,
  },
  {
    what: 'an invoke on a confirm channel',
    frame: JSON.stringify({
      t: 'invoke',
      id: 900,
      channel: 'confirm-answer',
      args: [{ id: asked.id, response: 0 }],
    }),
  },
  {
    what: 'a send on a confirm channel',
    frame: JSON.stringify({
      t: 'send',
      channel: 'shell:confirm-answer',
      args: [{ id: asked.id, response: 0 }],
    }),
  },
]
for (const forgery of forgeries) {
  const forger = await connectWhenReady()
  forger.socket.send(forgery.frame)
  const code = await Promise.race([forger.closed, sleep(2_000).then(() => 0)])
  check(code !== 0, `${forgery.what}: the sidecar kept the socket open`)
  console.log(`refused ${forgery.what} (closed ${String(code)})`)
}
// Writing the setting around the dialog is refused too.
const around = await connectWhenReady()
const aroundResult = await around.invoke('settings:set', SETTING, true).then(
  () => 'written',
  (error: unknown) => String(error),
)
check(aroundResult !== 'written', 'settings:set wrote the setting around its dialog')
console.log(`refused writing the setting directly: ${aroundResult}`)
// A well-formed call on a live channel that answers another kind of prompt
// (the quit confirmation) settles nothing here either.
await around.invoke('close-confirm:respond', String(asked.id), true).catch(() => undefined)
await around
  .invoke('close-confirm:respond', `confirm-${String(asked.id)}`, true)
  .catch(() => undefined)
console.log('a close-confirm:respond on a live channel settled nothing')
around.socket.close()

check(sidecar.exitCode === null, 'a forged frame took the sidecar down')
check(await stillPending(first, 1_000), 'the dialog settled without the stand-in shell answering')
check(confirms.length === 1, 'a forged frame raised another dialog')

shellSays({ op: 'confirm-answer', id: asked.id, response: asked.cancelId })
check((await first) === 'declined', 'Cancel did not decline it')
check((await setting()) !== true, 'Cancel left the setting on')
console.log('Cancel: declined, setting off')

// ---------------------------------------------------------------------------
// 2. The approve button saves it; turning it off asks nothing

const second = renderer.invoke(SET_CHANNEL, true)
const approve = await nextConfirm()
shellSays({ op: 'confirm-answer', id: approve.id, response: 0 })
check((await second) === 'saved', 'the approve button did not save it')
check((await setting()) === true, 'the approve button left the setting off')
console.log('Keep running: saved, setting on')

const asksBefore = confirms.length
check((await renderer.invoke(SET_CHANNEL, false)) === 'saved', 'turning it off was not saved')
check(confirms.length === asksBefore, 'turning it off asked the shell')
check((await setting()) === false, 'turning it off left the setting on')
console.log('turned off without a dialog')

// ---------------------------------------------------------------------------
// 2b. With COPSE_E2E=1, confirmNativeAction still asks the shell

const PROVIDER = { slug: 'shell-confirm-smoke', label: 'Shell confirm smoke' }
const denied = renderer.invoke('settings:save-extra-provider', PROVIDER).then(
  () => 'saved',
  (error: unknown) => String(error),
)
const providerAsk = await nextConfirm()
check(
  JSON.stringify(providerAsk.buttons) === JSON.stringify(['Deny', 'Save provider']),
  `the provider confirmation's buttons were ${JSON.stringify(providerAsk.buttons)}`,
)
check(providerAsk.cancelId === 0, 'the provider confirmation cancels with Deny')
shellSays({ op: 'confirm-answer', id: providerAsk.id, response: providerAsk.cancelId })
check(/not confirmed/.test(await denied), 'Deny did not refuse the provider')
console.log('COPSE_E2E=1: confirmNativeAction asked the stand-in shell, and Deny refused it')

const approved = renderer.invoke('settings:save-extra-provider', PROVIDER)
const approveAsk = await nextConfirm()
shellSays({ op: 'confirm-answer', id: approveAsk.id, response: 1 })
// The handler throws unless the confirmation was approved, so a save that
// resolves is one the stand-in's button allowed.
const saved = await approved.then(
  () => 'saved',
  (error: unknown) => String(error),
)
check(saved === 'saved', `Save provider did not save it: ${saved}`)
console.log('COPSE_E2E=1: Save provider, pressed in the stand-in shell, saved it')

// A close the shell holds for a window main does not have is let go, not left held.
const UNKNOWN_WINDOW = 999
shellSays({ op: 'window-event', winId: UNKNOWN_WINDOW, event: 'close-requested' })
const closeUntil = Date.now() + 10_000
while (
  !fromSidecar.some(
    (message) => message['op'] === 'close-answer' && message['winId'] === UNKNOWN_WINDOW,
  )
) {
  if (Date.now() > closeUntil) fail('a close for an unknown window was never answered')
  await sleep(50)
}
check(
  fromSidecar.some(
    (message) =>
      message['op'] === 'close-answer' &&
      message['winId'] === UNKNOWN_WINDOW &&
      message['close'] === true,
  ),
  'a close for an unknown window was answered with close: false',
)
console.log('a close for a window main does not have: answered close: true')

// ---------------------------------------------------------------------------
// 3. The shell closing its stdio with the dialog open declines it

// The sidecar starts the host in the background. On a busy machine its log can
// still be empty by the time the renderer finishes the earlier dialog checks.
// Establish that it is serving before disconnecting, then check the same pids.
const hostDeadline = Date.now() + 30_000
let hostsBefore = turnHostPids()
while (hostsBefore.length === 0) {
  if (sidecar.exitCode !== null) fail('the sidecar quit before the turn host was ready')
  if (Date.now() > hostDeadline) fail('the turn host never reported ready before shell close')
  await sleep(100)
  hostsBefore = turnHostPids()
}
check(hostsBefore.every(alive), 'the turn host exited before shell close')

const third = renderer.invoke(SET_CHANNEL, true)
await nextConfirm()
sidecar.stdin.end()
const outcome = await Promise.race([third, sleep(10_000).then(() => 'still open')])
check(outcome === 'declined', `closing the shell's stdio answered ${String(outcome)}`)
check((await setting()) !== true, "closing the shell's stdio left the setting on")
console.log('the stand-in shell closed its stdio: declined, setting off')

check(
  fromSidecar.some((message) => message['op'] === 'hello'),
  'the sidecar never said hello on the line',
)

// With the shell gone the sidecar quits on its own, unattended: nothing else
// would, and left running it would hold the profile against the next launch.
// The turn host it started is not its to stop.
const exitCode = await Promise.race([
  new Promise<number | null>((resolve) => {
    if (sidecar.exitCode !== null) resolve(sidecar.exitCode)
    else
      sidecar.once('exit', (code) => {
        resolve(code)
      })
  }),
  sleep(30_000).then(() => 'still running' as const),
])
check(exitCode === 0, `with the shell gone the sidecar ended with ${String(exitCode)}, not exit 0`)
check(!existsSync(join(userData, 'SingletonLock')), 'the sidecar left the profile locked')
check(hostsBefore.every(alive), 'the turn host did not outlive the sidecar')
console.log('the shell gone: the sidecar quit (exit 0), the profile unlocked, the host still up')

renderer.socket.close()
cleanUp()
console.log('SHELL CONFIRM PASS')
process.exit(0)
