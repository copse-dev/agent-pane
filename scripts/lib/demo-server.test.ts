import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { describe, it } from 'node:test'
import { demoServerOrigin, listenDemoServer } from './demo-server.mts'

function fixture(content: string): Server {
  return createServer((_request, response) => {
    response.end(content)
  })
}

describe('demo server for a single WebdriverIO launch', () => {
  it('gives concurrent checkouts distinct origins and serves their own builds', async () => {
    await using first = fixture('main')
    await using second = fixture('candidate')
    await Promise.all([listenDemoServer(first), listenDemoServer(second)])
    const main = demoServerOrigin(first)
    const candidate = demoServerOrigin(second)
    assert.match(main, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.notEqual(main, candidate)
    assert.equal(await (await fetch(main)).text(), 'main')
    assert.equal(await (await fetch(candidate)).text(), 'candidate')
    assert.equal(demoServerOrigin(first), main)
  })

  it('cannot supply a worker URL before startup or after shutdown', async () => {
    assert.throws(() => demoServerOrigin(undefined), /not listening/)
    const server = fixture('unavailable')
    assert.throws(() => demoServerOrigin(server), /not listening/)
    await listenDemoServer(server)
    await server[Symbol.asyncDispose]()
    assert.throws(() => demoServerOrigin(server), /not listening/)
  })
})
