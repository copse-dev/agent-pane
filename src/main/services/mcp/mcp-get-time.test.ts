import { it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { mcpToolVisibleTo } from '@copse/plugin-sdk/mcp-apps-schema.ts'
import { ToolRegistry, setPermissionGateForTests } from '../tool-registry.ts'
import { setApprovalHandler } from '../approval.ts'
import {
  clearMcpToolPermissionTargets,
  registerMcpToolPermissionTarget,
} from '../security/tool-permissions.ts'
import { setSetting } from '../storage/settings.ts'
import {
  getThreadExecutionContext,
  runWithThreadExecutionContext,
  type ThreadExecutionContext,
} from '../thread-execution-context.ts'
import { connectMcpClient, mcpToolResultText } from './mcp-registry.ts'
import { mcpToolName } from './mcp-config.ts'
import { extractUiResources } from './mcp-schema.ts'

// Only this exact official build is eligible for the optional browser run.
// @modelcontextprotocol/server-basic-vanillajs@2.0.3 (82221c0), dist/mcp-app.html.
const digest = 'bd332aada2a5aff326101e9069840bf62fb6b9eaad413496e655b09d735a5e53'
const resourceUri = 'ui://get-time/mcp-app.html'
const mimeType = 'text/html;profile=mcp-app'
const name = 'get-time'
const fullName = mcpToolName('fixture', name)
const initial = '2000-01-01T00:00:00.000Z'
const updated = '2000-01-01T00:00:01.000Z'
const owner: ThreadExecutionContext = {
  projectId: 'fixture',
  threadId: 'original',
  projectRoot: process.cwd(),
  root: process.cwd(),
  checkoutMode: 'shared',
  branch: null,
}

it('Get Time discovery, text fallback and refresh use the owning thread and ordinary approval gate', async () => {
  const path = process.env['COPSE_GET_TIME_HTML']
  const html = path ? await readFile(path, 'utf8') : '<p>Inert fixture</p>'
  if (path) assert.equal(createHash('sha256').update(html).digest('hex'), digest)
  const server = new Server(
    { name: 'fixture', version: '1' },
    { capabilities: { tools: {}, resources: {} } },
  )
  const client = new Client(
    { name: 'probe', version: '1' },
    { capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: [mimeType] } } } },
  )
  const [left, right] = InMemoryTransport.createLinkedPair()
  let reads = 0
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true },
        _meta: { ui: { resourceUri } },
      },
    ],
  }))
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
    assert.equal(params.uri, resourceUri)
    return { contents: [{ uri: resourceUri, mimeType, text: html }] }
  })
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    assert.equal(params.name, name)
    assert.deepEqual(params.arguments, {})
    const time = reads++ === 0 ? initial : updated
    return { content: [{ type: 'text', text: time }], structuredContent: { time } }
  })
  await server.connect(right)
  try {
    await connectMcpClient(client, left, 2000, 'fixture')
    assert.deepEqual(server.getClientCapabilities()?.extensions, {
      'io.modelcontextprotocol/ui': { mimeTypes: [mimeType] },
    })
    const { tools } = await client.listTools()
    assert.equal(tools.length, 1)
    const [tool] = tools
    assert.ok(tool && tool.name === name && tool.annotations?.readOnlyHint)
    assert.ok(mcpToolVisibleTo(tool._meta, 'app') && mcpToolVisibleTo(tool._meta, 'model'))
    const ui = z.object({ resourceUri: z.literal(resourceUri) }).parse(tool._meta?.['ui'])
    const registry = new ToolRegistry()
    const decisions = [true, false, true]
    setPermissionGateForTests(null)
    const id = registerMcpToolPermissionTarget({
      origin: 'user',
      serverName: 'fixture',
      toolName: name,
    })
    await setSetting('toolPermissionOverrides', { [id]: 'ask' })
    setApprovalHandler(async (request) => {
      assert.equal(request.allowRemember, false)
      assert.equal(getThreadExecutionContext()?.threadId, owner.threadId)
      assert.equal(getThreadExecutionContext()?.projectId, owner.projectId)
      return { approved: decisions.shift() ?? false, remember: false }
    })
    const results: unknown[] = []
    registry.register({
      name: fullName,
      description: 'Read synthetic time',
      provenance: 'external',
      parameters: z.strictObject({}),
      execute: async () => {
        const result = await client.callTool({ name, arguments: {} })
        const text = mcpToolResultText(result.content, {
          summarizeUiResources: true,
          imagesAttached: false,
        })
        assert.deepEqual(result.structuredContent, { time: text })
        assert.deepEqual(extractUiResources(result.content), [])
        results.push({ content: result.content, structuredContent: result.structuredContent })
        return text
      },
    })
    const invoke = () =>
      runWithThreadExecutionContext(owner, () =>
        registry.execute(fullName, {}, new AbortController().signal),
      )
    const fallback = await invoke()
    assert.equal(
      fallback,
      `<external_content source="${fullName}">\n${initial}\n</external_content>`,
    )
    const resource = await client.readResource({ uri: ui.resourceUri })
    assert.deepEqual(resource.contents, [{ uri: resourceUri, mimeType, text: html }])
    assert.deepEqual(extractUiResources([{ type: 'resource', resource: resource.contents[0] }]), [])
    const refresh = async (attempt: number) => {
      const response = await runWithThreadExecutionContext(
        { ...owner, threadId: 'background' },
        invoke,
      )
      if (attempt === 1) {
        assert.match(String(response), /User rejected/)
        assert.equal(reads, 1)
        return { error: { code: -32000, message: 'Refresh declined' } }
      }
      assert.equal(response, String(fallback).replace(initial, updated))
      return { result: results[1] }
    }
    if (path) {
      const child = spawn('python3', ['scripts/fixtures/get-time-browser.py'], {
        stdio: ['pipe', 'pipe', 'inherit'],
        timeout: 60000,
      })
      const exited = new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', (code) =>
          code === 0 ? resolve() : reject(new Error('Get Time browser failed')),
        )
      })
      const exchange = async () => {
        child.stdin.write(JSON.stringify({ html, result: results[0] }) + '\n')
        let attempt = 0
        for await (const line of createInterface({ input: child.stdout })) {
          assert.equal(line, 'refresh')
          assert.ok(++attempt <= 2)
          child.stdin.write(JSON.stringify(await refresh(attempt)) + '\n')
        }
        assert.equal(attempt, 2)
      }
      try {
        await Promise.all([exchange(), exited])
      } finally {
        child.kill()
      }
    } else {
      await refresh(1)
      await refresh(2)
    }
    assert.equal(reads, 2)
    assert.deepEqual(decisions, [])
  } finally {
    setApprovalHandler(null)
    await setSetting('toolPermissionOverrides', {})
    clearMcpToolPermissionTargets()
    await client.close()
    await server.close()
  }
})
