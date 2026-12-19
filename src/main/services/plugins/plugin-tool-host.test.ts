import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  PluginToolHost,
  PluginToolHostUnavailable,
  pluginToolSandboxOverlay,
  type PluginToolHostDependencies,
} from './plugin-tool-host.ts'
import { discoverPluginToolSource, type PluginToolSourceCandidate } from './plugin-tool-source.ts'
import { PluginBrowserPanelService, type PluginBrowserContents } from './plugin-browser-panel.ts'

const FAKE_WORKER = String.raw`
let buffer = '';
let pendingModel = null;
const send = (body) => process.stdout.write(JSON.stringify(body) + '\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl !== -1) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    const req = JSON.parse(line);
    if (req.op === 'initialize') {
      send({ type: 'response', id: req.id, ok: true, result: {
        tools: [{ name: 'personal_judge', description: 'Judge input', inputSchema: { type: 'object' } }],
        models: [{ id: 'judge' }],
      }});
    } else if (req.op === 'invoke') {
      if (req.kind === 'model') {
        pendingModel = req;
        if (req.input.prompt === 'browse') {
          send({ type: 'browser-call', id: 2, invocationId: req.id, op: 'open', url: 'https://example.test/start' });
        } else {
          send({ type: 'session-call', id: 1, invocationId: req.id, op: 'set', state: { externalId: 'chat-42' } });
        }
      } else {
        send({ type: 'response', id: req.id, ok: true, result: { answer: req.input.prompt } });
      }
    } else if (req.op === 'session-result' && pendingModel) {
      send({ type: 'response', id: pendingModel.id, ok: true, result: { text: pendingModel.input.prompt } });
      pendingModel = null;
    } else if (req.op === 'browser-result' && pendingModel) {
      send({ type: 'response', id: pendingModel.id, ok: true, result: req.result });
      pendingModel = null;
    } else if (req.op === 'shutdown') {
      send({ type: 'response', id: req.id, ok: true });
    }
    nl = buffer.indexOf('\n');
  }
});
`

const tempRoots: string[] = []

async function fixture(): Promise<PluginToolSourceCandidate> {
  const root = await mkdtemp(join(tmpdir(), 'copse-plugin-tool-host-'))
  tempRoots.push(root)
  await mkdir(join(root, 'dist'))
  await writeFile(join(root, 'dist', 'index.mjs'), 'export async function activate() {}\n')
  await writeFile(
    join(root, 'copse-plugin.json'),
    JSON.stringify({
      name: 'personal.host-test',
      version: '0.1.0',
      tools: {
        provides: ['personal_judge'],
      },
      models: {
        provides: [{ id: 'judge', label: 'Judge' }],
      },
      browser: { origins: ['https://example.test'] },
      runtime: { entrypoint: 'dist/index.mjs', apiVersion: 1 },
    }),
  )
  return discoverPluginToolSource(root)
}

const fakeDependencies: PluginToolHostDependencies = {
  sandboxAvailable: () => true,
  materialize: (candidate) => Promise.resolve(candidate),
  spawn: () => Promise.resolve(spawn(process.execPath, ['-e', FAKE_WORKER], { stdio: 'pipe' })),
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('plugin tool host', () => {
  it('fails closed before spawning when the OS sandbox is unavailable', async () => {
    const candidate = await fixture()
    let spawned = false
    await assert.rejects(
      PluginToolHost.start(candidate, {
        sandboxAvailable: () => false,
        materialize: (value) => Promise.resolve(value),
        spawn: () => {
          spawned = true
          return fakeDependencies.spawn(candidate, 'unused')
        },
      }),
      (error: unknown) =>
        error instanceof PluginToolHostUnavailable && /failed closed/i.test(error.message),
    )
    assert.equal(spawned, false)
  })

  it('registers and invokes tools through the bounded worker protocol', async () => {
    const host = await PluginToolHost.start(await fixture(), fakeDependencies)

    assert.deepEqual(
      host.registrations.tools.map((tool) => tool.name),
      ['personal_judge'],
    )
    assert.deepEqual(await host.invokeTool('personal_judge', { prompt: 'review this' }), {
      answer: 'review this',
    })
    await host.stop()
  })

  it('binds durable session calls to the active plugin model and thread', async () => {
    const writes: unknown[] = []
    const host = await PluginToolHost.start(await fixture(), {
      ...fakeDependencies,
      sessionStore: {
        get: () => Promise.resolve(null),
        set: (pluginId, threadId, state) => {
          writes.push({ pluginId, threadId, state })
          return Promise.resolve()
        },
        delete: () => Promise.resolve(),
      },
    })

    assert.deepEqual(
      await host.invokeModel('judge', {
        threadId: 'thread-7',
        prompt: 'review this',
        attachments: [],
        history: [],
      }),
      { text: 'review this' },
    )
    assert.deepEqual(writes, [
      {
        pluginId: 'personal.host-test',
        threadId: 'thread-7',
        state: { externalId: 'chat-42' },
      },
    ])
    await host.stop()
  })

  it('binds explicit browser calls to the declared origin and active model thread', async () => {
    let loadedUrl = 'about:blank'
    const browserService = new PluginBrowserPanelService({
      ensureTab: (): Promise<{ tabId: string; webContentsId: number }> =>
        Promise.resolve({ tabId: 'visible-tab', webContentsId: 7 }),
      contentsFromId: (): PluginBrowserContents => ({
        isDestroyed: (): boolean => false,
        getURL: (): string => loadedUrl,
        getTitle: (): string => 'Example',
        setAllowedOrigins: (): void => {},
        consumeBlockedUrl: (): null => null,
        loadURL: (url): Promise<void> => {
          loadedUrl = url
          return Promise.resolve()
        },
        stop: (): void => {},
        executeJavaScript: (): Promise<unknown> => Promise.resolve(true),
      }),
    })
    const host = await PluginToolHost.start(await fixture(), {
      ...fakeDependencies,
      browserService,
    })

    assert.deepEqual(
      await host.invokeModel('judge', {
        threadId: 'thread-browser',
        prompt: 'browse',
        attachments: [],
        history: [],
      }),
      {
        tabId: 'visible-tab',
        title: 'Example',
        url: 'https://example.test/start',
        active: true,
      },
    )
    assert.equal(loadedUrl, 'https://example.test/start')
    await host.stop()
  })

  it('fails closed when the worker emits malformed protocol data', async () => {
    const candidate = await fixture()
    await assert.rejects(
      PluginToolHost.start(candidate, {
        ...fakeDependencies,
        spawn: () =>
          Promise.resolve(
            // Reply to initialize before failing the protocol, and keep the
            // pipe open until the host tears it down. An immediate emit+exit
            // races initialize's write and tests EPIPE instead of bad JSON.
            spawn(
              process.execPath,
              [
                '-e',
                "process.stdin.resume(); process.stdin.once('data', () => process.stdout.write('not-json\\n'))",
              ],
              {
                stdio: 'pipe',
              },
            ),
          ),
      }),
      /invalid JSON/i,
    )
  })

  it(
    'rejects closed worker stdin without an uncaught stream error',
    { timeout: 10_000 },
    async (t) => {
      const candidate = await fixture()
      let worker: ReturnType<typeof spawn> | undefined
      let closedWorker: Promise<unknown[]> | undefined
      t.after(async () => {
        if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill()
        if (closedWorker) t.diagnostic(`Owned worker closed: ${JSON.stringify(await closedWorker)}`)
      })
      await assert.rejects(
        PluginToolHost.start(candidate, {
          ...fakeDependencies,
          spawn: async () => {
            const proc = spawn(
              process.execPath,
              [
                '-e',
                String.raw`
require('node:fs').closeSync(0);
process.stderr.write('stdin closed\n');
setInterval(() => {}, 1_000);
`,
              ],
              { stdio: 'pipe' },
            )
            worker = proc
            closedWorker = once(proc, 'close')
            assert.ok(proc.stderr)
            proc.stderr.setEncoding('utf8')
            const ready: unknown[] = await once(proc.stderr, 'data')
            assert.equal(ready[0], 'stdin closed\n')
            assert.equal(proc.exitCode, null)
            assert.equal(proc.stdin.destroyed, false)
            t.diagnostic(
              `Owned worker ${String(proc.pid)} acknowledged closed stdin before host initialization`,
            )
            return proc
          },
        }),
        (error: unknown) =>
          error instanceof PluginToolHostUnavailable && /EPIPE/.test(error.message),
      )
    },
  )

  it(
    'rejects pending and future requests after worker stdin fails',
    { timeout: 10_000 },
    async (t) => {
      const invoked = Promise.withResolvers<undefined>()
      let invocationCount = 0
      const worker = spawn(
        process.execPath,
        [
          '-e',
          String.raw`
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl !== -1) {
    const req = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (req.op === 'initialize') {
      process.stdout.write(JSON.stringify({
        type: 'response', id: req.id, ok: true, result: { tools: [], models: [] }
      }) + '\n');
    } else if (req.op === 'invoke') {
      process.send('invoked');
    }
    nl = buffer.indexOf('\n');
  }
});
`,
        ],
        { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] },
      )
      const closedWorker: Promise<unknown[]> = once(worker, 'close')
      t.after(async () => {
        if (worker.exitCode === null && worker.signalCode === null) worker.kill()
        await closedWorker
      })
      worker.on('message', (message: unknown) => {
        if (message !== 'invoked') return
        invocationCount += 1
        if (invocationCount === 2) invoked.resolve(undefined)
      })
      const host = await PluginToolHost.start(await fixture(), {
        ...fakeDependencies,
        spawn: () => Promise.resolve(worker),
      })
      const first = assert.rejects(host.invokeTool('one', {}), PluginToolHostUnavailable)
      const second = assert.rejects(host.invokeTool('two', {}), PluginToolHostUnavailable)
      await invoked.promise
      assert.ok(worker.stdin)
      worker.stdin.destroy(new Error('worker input failed'))
      await Promise.all([first, second])
      await assert.rejects(host.invokeTool('three', {}), /not running/i)
      await host.stop()
      await host.stop()
      t.diagnostic(
        `Owned worker ${String(worker.pid)} closed: ${JSON.stringify(await closedWorker)}`,
      )
      assert.equal(invocationCount, 2)
    },
  )

  it('rejects startup when the worker exits before initialization', async () => {
    const candidate = await fixture()
    let closedWorker: Promise<unknown[]> | undefined
    const warnings: string[] = []
    const warn = console.warn
    console.warn = (...values: unknown[]): void => {
      warnings.push(values.map(String).join(' '))
    }
    try {
      await assert.rejects(
        PluginToolHost.start(candidate, {
          ...fakeDependencies,
          spawn: () => {
            const worker = spawn(
              process.execPath,
              ['-e', "process.stderr.write('fatal startup detail\\n'); process.exit(2)"],
              { stdio: 'pipe' },
            )
            closedWorker = once(worker, 'close')
            return Promise.resolve(worker)
          },
        }),
        (error: unknown) =>
          error instanceof PluginToolHostUnavailable && /worker exited|EPIPE/i.test(error.message),
      )
      await closedWorker
    } finally {
      console.warn = warn
    }
    assert.ok(warnings.some((line) => /code 2.*fatal startup detail/i.test(line)))
  })

  it('stops before spawn when source bytes change during startup', async () => {
    const candidate = await fixture()
    await writeFile(
      join(candidate.sourcePath, 'dist', 'index.mjs'),
      'export const changed = true\n',
    )
    await assert.rejects(PluginToolHost.start(candidate, fakeDependencies), /changed while/i)
  })

  it('denies direct network and writes while allowing only plugin and worker reads', () => {
    const overlay = pluginToolSandboxOverlay(
      '/Users/me/plugins/example',
      '/Applications/Copse/worker.js',
    )
    assert.deepEqual(overlay.network, {
      allowedDomains: [],
      deniedDomains: [],
      allowLocalBinding: false,
    })
    const filesystem = overlay.filesystem
    assert.ok(filesystem)
    assert.ok(filesystem.allowRead)
    assert.deepEqual(filesystem.allowWrite, [])
    assert.ok(filesystem.denyRead.includes('/Users'))
    assert.ok(filesystem.allowRead.includes('/Users/me/plugins/example/**'))
    assert.ok(filesystem.allowRead.includes('/Applications/Copse/**'))
  })
})
