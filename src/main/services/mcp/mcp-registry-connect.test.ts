import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { Client as HttpClient, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { connectMcpClient } from './mcp-registry.ts'

describe('connectMcpClient', () => {
  it('closes the transport of a server that never finishes initializing', async () => {
    // The server end is started but never answers `initialize`, like a stdio
    // server that is still booting when the connect deadline passes.
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    let serverClosed = false
    serverTransport.onclose = (): void => {
      serverClosed = true
    }
    await serverTransport.start()
    const client = new Client({ name: 'test', version: '0.0.0' }, { capabilities: {} })

    await assert.rejects(
      connectMcpClient(client, clientTransport, 20, 'Connecting to "slow"'),
      /Connecting to "slow" timed out after 20ms/,
    )
    assert.equal(serverClosed, true, 'the timed-out connection is closed, not left initializing')
  })

  it('closes an unbound HTTP probe before a late reply can start a legacy session', async (t) => {
    const requests: string[] = []
    const release = Promise.withResolvers<undefined>()
    const disconnected = Promise.withResolvers<boolean>()
    const server = createServer((req, res) => {
      requests.push(String(req.headers['mcp-method'] ?? req.method))
      if (requests.length > 1) {
        res.writeHead(500).end()
        return
      }
      res.once('close', () => {
        disconnected.resolve(!res.writableEnded)
      })
      // A 400 normally sends the client down the initialize fallback path.
      void release.promise.then(() => res.writeHead(400).end())
    })
    t.after(() => {
      release.resolve(undefined)
      server.close()
      server.closeAllConnections()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${String(address.port)}/mcp`),
    )
    // Leave the SDK deadline longer than Copse's to exercise the outer timeout.
    const client = new HttpClient(
      { name: 'test', version: '0' },
      { versionNegotiation: { mode: 'auto' } },
    )
    await assert.rejects(
      connectMcpClient(client, transport, 1000, 'Discovery'),
      /Discovery timed out/,
    )
    const aborted = await Promise.race([disconnected.promise, delay(2000, false, { ref: false })])
    assert.equal(aborted, true, 'the probe socket was closed before the server replied')
    // With the probe socket gone, the late 400 has no reader, so no fallback can follow.
    assert.deepEqual(requests, ['server/discover'])
  })
})
