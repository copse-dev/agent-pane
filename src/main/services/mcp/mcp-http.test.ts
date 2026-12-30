import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { it } from 'node:test'
import { z } from 'zod'
import { createFirstPartyPluginRegistry } from '@copse/agent/plugins/first-party-plugins.ts'
import { setDefaultPluginRegistry } from '@copse/agent/plugins/default-plugin-registry.ts'
import { decodeWithSchema, safeJsonParse } from '@shared/safe-json.ts'
import { setElectronAppRuntime } from '../electron-app-runtime.ts'
import { ToolRegistry, setPermissionGateForTests } from '../tool-registry.ts'
import { mcpToolName } from './mcp-config.ts'
import { getMcpServerStatuses, loadMcpServers, shutdownMcpServers } from './mcp-registry.ts'
import { saveUserMcpServer } from './mcp-user-config.ts'

const decode = decodeWithSchema(
  z.object({
    method: z.string(),
    id: z.union([z.number(), z.string()]).optional(),
    params: z.object({ _meta: z.record(z.string(), z.unknown()).optional() }).optional(),
  }),
)
const modern = '2026-07-28'
const legacy = '2025-11-25'
const info = { name: 'fixture', version: '1' }
const capabilities = { tools: {} }
const tool = { name: 'read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return 'http://127.0.0.1:' + String(address.port)
}

it('loads Settings HTTP servers of both eras, scopes headers and forwards cancellation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'copse-mcp-'))
  const previous = process.env['COPSE_E2E']
  process.env['COPSE_E2E'] = '1'
  setElectronAppRuntime({ userDataPath: dir, version: '0', isPackaged: false })
  setDefaultPluginRegistry(createFirstPartyPluginRegistry())
  const tools = new ToolRegistry()
  const key = (server: string): string => mcpToolName(server, 'read')
  setPermissionGateForTests(async (check) =>
    ['old', 'new', 'slow', 'expired'].some((name) => check.toolName === key(name)),
  )
  let forwarded = 0
  const sink = createServer((_req, res) => {
    forwarded++
    res.writeHead(404).end()
  })
  const other = await listen(sink)
  const calls = new Map<string, string[]>()
  const errors: unknown[] = []
  const started = Promise.withResolvers<undefined>()
  const server = createServer((req, res) => {
    void (async (): Promise<void> => {
      if (req.method === 'GET') {
        res.writeHead(405).end()
        return
      }
      const msg = safeJsonParse(await text(req), decode)
      assert.ok(msg)
      const path = req.url
      assert.ok(path)
      assert.equal(req.headers['x-fixture'], 'local')
      const methods = calls.get(path) ?? []
      methods.push(msg.method)
      calls.set(path, methods)
      if (path === '/cross') {
        res.writeHead(307, { location: other }).end()
        return
      }
      if (path === '/new') {
        res.writeHead(307, { location: '/target' }).end()
        return
      }
      if (path === '/configured') assert.equal(req.headers.authorization, 'Fixture')
      if (
        path === '/configured' ||
        path === '/locked' ||
        (path === '/expired' && msg.method === 'tools/call')
      ) {
        res.writeHead(401).end()
        return
      }
      const old = path === '/old'
      if (old && msg.method === 'server/discover') {
        res.writeHead(400).end()
        return
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end()
        return
      }
      if (!old) {
        assert.equal(req.headers['mcp-protocol-version'], modern)
        assert.equal(req.headers['mcp-method'], msg.method)
        assert.equal(req.headers['mcp-session-id'], undefined)
        assert.equal(msg.params?._meta?.['io.modelcontextprotocol/protocolVersion'], modern)
        if (msg.method === 'tools/call') assert.equal(req.headers['mcp-name'], 'read')
      }
      if (path === '/slow' && msg.method === 'tools/call') {
        started.resolve(undefined)
        return
      }
      const cache = { ttlMs: 0, cacheScope: 'private' }
      const replies = new Map<string, unknown>([
        ['initialize', { protocolVersion: legacy, capabilities, serverInfo: info }],
        ['server/discover', { supportedVersions: [modern], capabilities, ...cache }],
        ['tools/list', { tools: [tool], ...(old ? {} : cache) }],
        ['tools/call', { content: [{ type: 'text', text: 'fixture-42' }] }],
      ])
      const result = replies.get(msg.method)
      assert.ok(result && typeof result === 'object', msg.method)
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: old
          ? result
          : {
              ...result,
              resultType: 'complete',
              _meta: { 'io.modelcontextprotocol/serverInfo': info },
            },
      })
      if (path === '/target' && msg.method === 'tools/call') {
        res
          .writeHead(200, { 'content-type': 'text/event-stream' })
          .end('event: message\ndata: ' + body + '\n\n')
      } else res.writeHead(200, { 'content-type': 'application/json' }).end(body)
    })().catch((error: unknown) => {
      errors.push(error)
      res.writeHead(500).end()
    })
  })
  t.after(async () => {
    await shutdownMcpServers()
    for (const listener of [server, sink]) {
      listener.close()
      listener.closeAllConnections()
    }
    setPermissionGateForTests(null)
    setDefaultPluginRegistry(null)
    setElectronAppRuntime(null)
    if (previous === undefined) delete process.env['COPSE_E2E']
    else process.env['COPSE_E2E'] = previous
    await rm(dir, { recursive: true, force: true })
  })
  const base = await listen(server)
  for (const name of ['old', 'new', 'cross', 'locked', 'configured', 'expired', 'slow']) {
    const saved = await saveUserMcpServer(
      {
        name,
        transport: 'http',
        url: base + '/' + name,
        headers: [
          { key: 'X-Fixture', value: 'local' },
          ...(name === 'configured' ? [{ key: 'Authorization', value: 'Fixture' }] : []),
        ],
      },
      { takenNames: new Map() },
    )
    assert.ok(saved.ok)
  }
  await loadMcpServers(tools)
  assert.deepEqual(errors, [])
  const status = (name: string): ReturnType<typeof getMcpServerStatuses>[number] | undefined =>
    getMcpServerStatuses().find((s) => s.name === name)
  assert.equal(status('locked')?.auth, 'required')
  assert.equal(status('configured')?.state, 'error')
  assert.equal(status('configured')?.auth, undefined)
  assert.equal(status('cross')?.state, 'error')
  assert.equal(forwarded, 0)
  const call = (
    name: string,
    signal = new AbortController().signal,
  ): ReturnType<ToolRegistry['execute']> => tools.execute(key(name), {}, signal)
  for (const name of ['old', 'new'])
    assert.equal(
      await call(name),
      `<external_content source="${key(name)}">\nfixture-42\n</external_content>`,
    )
  assert.deepEqual(calls.get('/old'), [
    'server/discover',
    'initialize',
    'notifications/initialized',
    'tools/list',
    'tools/call',
  ])
  assert.deepEqual(calls.get('/target'), ['server/discover', 'tools/list', 'tools/call'])
  await assert.rejects(call('expired'), /sign in again/)
  assert.equal(status('expired')?.auth, 'required')
  const controller = new AbortController()
  const pending = call('slow', controller.signal)
  await Promise.race([
    started.promise,
    pending.then(() => assert.fail('Slow tool completed before abort')),
  ])
  controller.abort()
  await assert.rejects(pending, /abort|cancel/i)
  assert.deepEqual(errors, [])
})
