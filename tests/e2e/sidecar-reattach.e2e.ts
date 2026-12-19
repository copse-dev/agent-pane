import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { $, browser, expect } from '@wdio/globals'
import { copseUserDataDir } from '../../src/main/services/storage/copse-paths.ts'
import { writeE2eEnv } from './helpers/e2e-env.ts'
import {
  connectSidecarRenderer,
  startHeadlessSidecar,
  type HeadlessSidecar,
  type SidecarRenderer,
} from './helpers/headless-sidecar.ts'
import {
  e2eWorkspaceDir,
  resetUserData,
  seedEmptyProject,
  seedStableWorkspace,
} from './helpers/seed-config.ts'
import { alive, liveTurnHosts } from './helpers/turn-host-processes.ts'

/**
 * Kill, relaunch, reattach, headless (`docs/plans/desktop-shell-client.md`,
 * step 6). The windowed gate (`tests/e2e-shell/shell-reattach.e2e.ts`) drives
 * the shell's own window; this runs the same steps on every pull request with
 * the sidecar alone and a WebSocket client in the webview's place:
 *
 * 1. The sidecar sends a turn to the host, which holds it after its first answer.
 * 2. The sidecar dies with SIGKILL.
 * 3. The host still runs and holds the thread's writer lease, and nothing has
 *    written the thread since.
 * 4. A second sidecar on the profile follows the turn: running, with the
 *    output so far.
 * 5. Releasing the hold finishes it there.
 * 6. One prompt, one reply, one dispatch operation, one turn, in the host.
 */
const PROJECT_ID = 'e2e-sidecar-reattach'
const SCENARIO_ID = 'sidecar-reattach'
const NOTES = 'NOTES.md'
const PROMPT = 'Read the release notes and say what is left.'
const FIRST = 'Reading the release notes first.'
const HOLD = 'after-kill'
const REPLY = 'Only the changelog is left before the release.'

function hostPids(): number[] {
  return liveTurnHosts(copseUserDataDir())
}

function hostLog(): string {
  const path = join(copseUserDataDir(), 'logs', 'turn-host.log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

function threadDir(threadId: string): string {
  return join(e2eWorkspaceDir(), PROJECT_ID, threadId)
}

function threadStatus(threadId: string): string | null {
  const path = join(threadDir(threadId), 'meta.json')
  if (!existsSync(path)) return null
  return /"status"\s*:\s*"(\w+)"/.exec(readFileSync(path, 'utf8'))?.[1] ?? null
}

function record(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value))
  return Object.fromEntries(Object.entries(value))
}

/** The host's note that it took the turn (`host-dispatch-record.ts`). */
function dispatchRecord(threadId: string): Record<string, unknown> | null {
  return record(join(threadDir(threadId), 'host-dispatch.json'))
}

/** The thread's current writer lease: its highest epoch (`@copse/thread-store/writer-lease.ts`). */
function writerLease(threadId: string): Record<string, unknown> | null {
  const epochs = readdirSync(threadDir(threadId))
    .map((name) => /^writer\.lease\.(\d+)$/.exec(name)?.[1])
    .filter((epoch) => epoch !== undefined)
    .map(Number)
  if (epochs.length === 0) return null
  return record(join(threadDir(threadId), `writer.lease.${String(Math.max(...epochs))}`))
}

/** Each file in the thread's directory but the lease's, with when it last changed. */
function threadWrites(threadId: string): Map<string, number> {
  const writes = new Map<string, number>()
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // The host renews its lease while it holds the turn.
      if (entry.name.startsWith('writer.lease')) continue
      const relative = `${prefix}${entry.name}`
      if (entry.isDirectory()) walk(join(dir, entry.name), `${relative}/`)
      else writes.set(relative, statSync(join(dir, entry.name)).mtimeMs)
    }
  }
  walk(threadDir(threadId), '')
  return writes
}

/** The thread's messages as the webview loads them: role and text. */
async function messages(
  renderer: SidecarRenderer,
  threadId: string,
): Promise<{ role: string; text: string }[]> {
  const loaded = await renderer.invoke('threads:load-messages', PROJECT_ID, threadId)
  assert.ok(Array.isArray(loaded), 'threads:load-messages answers a list')
  return loaded.map((message: unknown) => {
    assert.ok(typeof message === 'object' && message !== null)
    const role: unknown = Reflect.get(message, 'role')
    const content: unknown = Reflect.get(message, 'content')
    return {
      role: typeof role === 'string' ? role : '',
      text: typeof content === 'string' ? content : JSON.stringify(content),
    }
  })
}

async function appPid(): Promise<number> {
  const pid = await browser.execute(
    async () =>
      (await window.api.processManager.snapshot()).processes.find((row) => row.type === 'App')
        ?.pid ?? null,
  )
  assert.ok(pid !== null && pid > 1)
  return pid
}

describe('the desktop shell killed mid-turn, headless', function () {
  this.timeout(300_000)
  let fixtureDir = ''
  let threadId = ''
  const sidecars: HeadlessSidecar[] = []

  before(async function () {
    // Linux only (tests/e2e/exclusions.json): it finds and checks this
    // profile's processes through /proc, which macOS does not have.
    if (process.platform !== 'linux') this.skip()
    fixtureDir = mkdtempSync(join(tmpdir(), 'copse-e2e-sidecar-reattach-'))
    const scenarios = join(fixtureDir, 'host-scenarios.json')
    // The host the sidecar starts takes its scripted turn from here.
    writeFileSync(
      scenarios,
      JSON.stringify([
        {
          scenarioId: SCENARIO_ID,
          scenario: {
            title: 'A turn held across a killed sidecar',
            turns: [
              {
                user: PROMPT,
                responses: [
                  { text: FIRST, toolCalls: [{ name: 'read_file', args: { path: NOTES } }] },
                  { waitFor: HOLD, text: REPLY },
                ],
              },
            ],
          },
        },
      ]),
    )
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: fixtureDir, COPSE_E2E_HOST_SCENARIOS: scenarios })
    // A new fixture: the launcher stops any host a previous app left running.
    resetUserData()
    seedEmptyProject(
      seedStableWorkspace({ files: { [NOTES]: '# Release\n\n- [ ] changelog\n- [x] tag\n' } }),
      PROJECT_ID,
      { model: 'claude-sonnet-4-6', subagentsEnabled: false },
    )
    await browser.reloadSession()
    await $('.prompt-input').waitForExist({ timeout: 60_000 })
    // What the shell does not offer stays off: the host has no agent's
    // browser, and protected review's second window is not the shell's to open.
    await browser.execute(async () => {
      await window.api.settings.set('browserToolsEnabled', false)
      await window.api.settings.set('protectedConfirmationsEnabled', false)
    })
    const row = await $('.chat-row.selected').getElement()
    await row.waitForExist({ timeout: 30_000 })
    threadId = (await row.getAttribute('data-thread-id')) ?? ''
    assert.ok(threadId, 'a thread is selected')
    // The Electron app only seeds the profile: it goes, and the sidecar is its client.
    const pid = await appPid()
    writeFileSync(
      join(fixtureDir, 'request.json'),
      JSON.stringify({ id: randomUUID(), action: 'quit' }),
    )
    await browser.waitUntil(() => !alive(pid), {
      timeout: 60_000,
      interval: 100,
      timeoutMsg: 'the Electron app did not quit',
    })
  })

  after(async () => {
    for (const sidecar of sidecars) if (!sidecar.exited()) sidecar.process.kill('SIGKILL')
    writeE2eEnv({ COPSE_E2E_NATIVE_ALERTS: undefined, COPSE_E2E_HOST_SCENARIOS: undefined })
    // Only this isolated profile's host: recorded by the host itself, and
    // still carrying this profile in its environment.
    for (const pid of hostPids()) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // It may have stopped already.
      }
    }
    if (fixtureDir) rmSync(fixtureDir, { recursive: true, force: true })
    resetUserData()
    await browser.reloadSession()
  })

  it('keeps the turn in the host across a SIGKILL of the sidecar, and finishes it once after a relaunch', async () => {
    // 1. The webview's Send: the host takes the turn, answers once, and holds.
    const firstEndpoint = join(fixtureDir, 'endpoint-1.json')
    const first = startHeadlessSidecar(firstEndpoint)
    sidecars.push(first)
    const firstRenderer = await connectSidecarRenderer(first, firstEndpoint)
    void firstRenderer.invoke('agent:run', PROJECT_ID, threadId, PROMPT).catch(() => undefined)
    await browser
      .waitUntil(
        async () =>
          (await messages(firstRenderer, threadId)).some(
            (message) => message.role === 'assistant' && message.text.includes(FIRST),
          ),
        { timeout: 60_000, interval: 250, timeoutMsg: 'the first answer never arrived' },
      )
      .catch((error: unknown) => {
        throw new Error(`${String(error)}\n--- sidecar\n${first.output()}\n--- host\n${hostLog()}`)
      })
    await browser.waitUntil(() => threadStatus(threadId) === 'running', {
      timeout: 15_000,
      timeoutMsg: 'the turn is not running in the host',
    })
    const claimed = dispatchRecord(threadId)
    assert.ok(claimed, 'the host wrote its dispatch record')
    expect(claimed['state']).toBe('claimed')
    const hosts = hostPids()
    expect(hosts).toHaveLength(1)
    const hostPid = hosts[0] ?? 0

    // 2. A crash, not a quit. The time is taken before the kill, so a write in
    // the moments the process takes to die still counts as a write after it.
    const killedAt = Date.now()
    first.process.kill('SIGKILL')
    await first.exit

    // 3. The host runs on and holds the lease; nothing has written the thread since.
    const before = threadWrites(threadId)
    // Watch the thread for three seconds after the kill; a write ends the watch early.
    const writtenSince = (): string[] =>
      [...threadWrites(threadId)]
        .filter(([path, mtime]) => before.get(path) !== mtime || mtime > killedAt)
        .map(([path]) => path)
    const quietUntil = killedAt + 3_000
    let written = writtenSince()
    while (written.length === 0 && Date.now() < quietUntil) {
      await browser.pause(100)
      written = writtenSince()
    }
    expect(alive(hostPid)).toBe(true)
    const lease = writerLease(threadId)
    assert.ok(lease, 'the thread has a writer lease')
    expect(lease['pid']).toBe(hostPid)
    expect(lease['releasedAt']).toBeUndefined()
    expect(threadStatus(threadId)).toBe('running')
    expect(written).toEqual([])

    // 4. A relaunch follows the turn: running, with the output so far.
    const secondEndpoint = join(fixtureDir, 'endpoint-2.json')
    const second = startHeadlessSidecar(secondEndpoint)
    sidecars.push(second)
    const renderer = await connectSidecarRenderer(second, secondEndpoint)
    await browser.waitUntil(
      async () => {
        const running = await renderer.invoke('agent:running-thread-ids')
        return Array.isArray(running) && running.includes(threadId)
      },
      {
        timeout: 60_000,
        interval: 250,
        timeoutMsg: 'the relaunch did not follow the running turn',
      },
    )
    expect(
      (await messages(renderer, threadId)).filter((message) => message.text.includes(FIRST)),
    ).toHaveLength(1)
    expect(hostPids()).toEqual([hostPid])

    // 5. Release the hold: the turn finishes where it ran.
    await renderer.invoke('test:releaseMockScenario', SCENARIO_ID, HOLD)
    await browser.waitUntil(() => threadStatus(threadId) === 'idle', {
      timeout: 30_000,
      timeoutMsg: 'the host turn did not finish',
    })

    // 6. Once.
    const final = await messages(renderer, threadId)
    expect(
      final.filter((message) => message.role === 'user').map((message) => message.text.trim()),
    ).toEqual([PROMPT])
    expect(final.filter((message) => message.text.includes(REPLY))).toHaveLength(1)
    expect(dispatchRecord(threadId)).toEqual({ ...claimed, state: 'ended', at: expect.any(Number) })
    const started = hostLog()
      .split('\n')
      .filter((line) => line.includes(`thread ${threadId}: turn starting`))
    expect(started).toHaveLength(1)
    expect(hostPids()).toEqual([hostPid])
    renderer.close()
  })
})
