/**
 * R2 exit gate (`docs/plans/execution-runtime-security.md`): the secret canary
 * never reaches the workload, approved GitHub work succeeds through the
 * broker, and the same process cannot reach an unapproved origin or reuse
 * another execution's grant.
 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { humanPrincipal, type RuntimeProfile } from '@shared/threads/execution-runtime.ts'
import type { RecordDecisionInput } from '../security/decision-log-store.ts'
import {
  createGitHubCredentialBroker,
  GITHUB_CREDENTIAL_REF,
  GITHUB_GRANT_AUDIT_LINES_PER_KIND,
  GITHUB_BROKER_MAX_CONCURRENT_REQUESTS,
  GITHUB_GRANT_MAX_CONCURRENT_REQUESTS,
  GITHUB_GRANT_TTL_MS,
  readCappedBody,
  UpstreamResponseTooLargeError,
  type IssuedGitHubGrant,
  type UpstreamRequest,
} from './github-broker.ts'

const CANARY = 'ghp_CANARYcanaryCANARYcanary0123456789'

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

function call(
  grant: IssuedGitHubGrant,
  options: {
    method?: string
    path?: string
    host?: string
    authorization?: string
    body?: string
    headers?: Record<string, string>
  } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath: grant.socketPath,
        method: options.method ?? 'GET',
        path: options.path ?? '/user',
        headers: {
          host: options.host ?? 'api.github.com',
          authorization: options.authorization ?? `token ${grant.env.GH_TOKEN}`,
          ...options.headers,
        },
      },
      (res) => {
        let body = ''
        res.on('data', (chunk: Buffer) => {
          body += chunk.toString()
        })
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
        })
      },
    )
    req.once('error', reject)
    req.end(options.body)
  })
}

interface StalledRequest {
  readonly socket: Socket
  /** Resolves with everything received once it matches `pattern`; rejects after `ms`. */
  readonly waitFor: (pattern: RegExp, ms: number) => Promise<string>
  readonly closed: Promise<void>
}

/**
 * Open a raw connection and send a request whose headers promise a body that
 * never comes. `expect: 100-continue` makes Node answer "100 Continue" just
 * before it hands the request to the broker, so a test can tell when the
 * broker holds it.
 */
function stalledRequest(grant: IssuedGitHubGrant, method: string, path: string): StalledRequest {
  const socket = connect(grant.socketPath)
  let text = ''
  const listeners = new Set<() => void>()
  socket.on('data', (chunk: Buffer) => {
    text += chunk.toString()
    for (const listener of listeners) listener()
  })
  socket.on('error', () => {})
  const closed = new Promise<void>((resolve) => {
    socket.on('close', () => {
      resolve()
    })
  })
  socket.write(
    `${method} ${path} HTTP/1.1\r\nhost: api.github.com\r\n` +
      `authorization: token ${grant.env.GH_TOKEN}\r\n` +
      'expect: 100-continue\r\ncontent-type: application/json\r\n' +
      'content-length: 1048000\r\n\r\n',
  )
  const waitFor = (pattern: RegExp, ms: number): Promise<string> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        if (!pattern.test(text)) return
        listeners.delete(check)
        clearTimeout(timer)
        resolve(text)
      }
      const timer = setTimeout(() => {
        listeners.delete(check)
        reject(
          new Error(`no ${String(pattern)} within ${String(ms)} ms; got ${JSON.stringify(text)}`),
        )
      }, ms)
      listeners.add(check)
      check()
    })
  return { socket, waitFor, closed }
}

/** A client that sends a read and then never reads the reply. */
function unreadRequest(grant: IssuedGitHubGrant): Socket {
  const socket = connect(grant.socketPath)
  socket.pause()
  socket.on('error', () => {})
  socket.write(
    'GET /user HTTP/1.1\r\nhost: api.github.com\r\n' +
      `authorization: token ${grant.env.GH_TOKEN}\r\n\r\n`,
  )
  return socket
}

describe('GitHub credential broker', () => {
  let stateDir: string
  let now: number
  let upstreamCalls: UpstreamRequest[]
  let records: RecordDecisionInput[]
  let upstreamStatus: number
  let upstreamHeaders: [string, string][]
  let grants: IssuedGitHubGrant[]
  let requestTimeoutMs: number
  let permitted: boolean
  let upstreamError: Error | null
  let upstreamTimeoutMs: number
  let upstreamHangs: boolean
  let onUpstream: () => void
  let upstreamBody: Buffer
  let onRecord: () => void

  const broker = (): ReturnType<typeof createGitHubCredentialBroker> =>
    createGitHubCredentialBroker({
      resolveToken: () => Promise.resolve(CANARY),
      upstream: (request) => {
        upstreamCalls.push(request)
        onUpstream()
        if (upstreamError) return Promise.reject(upstreamError)
        // Never settles and ignores its signal: only the broker's own deadline ends it.
        if (upstreamHangs) return new Promise<never>(() => undefined)
        return Promise.resolve({
          status: upstreamStatus,
          headers: upstreamHeaders,
          body: upstreamBody,
        })
      },
      record: (input) => {
        records.push(input)
        onRecord()
      },
      now: () => now,
      stateDir: () => stateDir,
      requestTimeoutMs,
      upstreamTimeoutMs,
    })

  /** Resolves once the fake upstream has received `count` requests. */
  const upstreamReached = (count: number): Promise<void> =>
    new Promise((resolve) => {
      onUpstream = (): void => {
        if (upstreamCalls.length >= count) resolve()
      }
    })

  async function issue(threadId = 'thread-a'): Promise<IssuedGitHubGrant> {
    const grant = await broker().issue({
      principal: humanPrincipal('proj'),
      projectId: 'proj',
      threadId,
      profile: { kind: 'local', containment: 'contained' },
      stillPermitted: () => permitted,
    })
    grants.push(grant)
    return grant
  }

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'copse-gh-broker-'))
    now = 1_000
    upstreamCalls = []
    records = []
    upstreamStatus = 200
    upstreamHeaders = [['content-type', 'application/json']]
    grants = []
    requestTimeoutMs = 30_000
    permitted = true
    upstreamError = null
    upstreamTimeoutMs = 30_000
    upstreamHangs = false
    onUpstream = (): void => undefined
    upstreamBody = Buffer.from('{"login":"octocat"}')
    onRecord = (): void => undefined
  })

  afterEach(async () => {
    await Promise.all(grants.map((grant) => grant.release()))
    rmSync(stateDir, { recursive: true, force: true })
  })

  it('attaches the real token upstream and hands the child only a capability', async () => {
    const grant = await issue()
    assert.notEqual(grant.env['GH_TOKEN'], CANARY)
    assert.equal(JSON.stringify(grant.env).includes(CANARY), false)
    assert.deepEqual(grant.grant.network?.origins, ['https://api.github.com'])
    assert.equal(grant.grant.credentialRef, GITHUB_CREDENTIAL_REF)
    assert.equal(grant.grant.expiresAt, 1_000 + GITHUB_GRANT_TTL_MS)

    const reply = await call(grant)
    assert.equal(reply.status, 200)
    assert.equal(reply.body, '{"login":"octocat"}')
    assert.equal(upstreamCalls.length, 1)
    const [sent] = upstreamCalls
    assert.ok(sent)
    assert.equal(sent.url, 'https://api.github.com/user')
    assert.equal(sent.headers['authorization'], `token ${CANARY}`)
  })

  it('refuses another host, another grant and an expired or released grant', async () => {
    const mine = await issue('thread-a')
    const theirs = await issue('thread-b')

    assert.equal((await call(mine, { host: 'evil.example' })).status, 403)
    assert.equal((await call(mine, { host: 'github.com' })).status, 403)
    assert.equal((await call(mine, { authorization: `token ${CANARY}` })).status, 401)
    assert.equal((await call(mine, { authorization: `token ${theirs.env.GH_TOKEN}` })).status, 401)
    assert.equal((await call(mine, { authorization: '' })).status, 401)
    assert.equal(upstreamCalls.length, 0)

    now += GITHUB_GRANT_TTL_MS
    assert.equal((await call(mine)).status, 401)

    await theirs.release()
    await theirs.release()
    await assert.rejects(call(theirs))
    assert.equal(existsSync(theirs.socketPath), false)
    assert.equal(upstreamCalls.length, 0)
  })

  it('refuses to issue a grant for a command outside the sandbox', async () => {
    const outside: RuntimeProfile[] = [
      { kind: 'local', containment: 'host' },
      { kind: 'ssh', hostId: 'build-box' },
    ]
    for (const profile of outside) {
      const attempt = broker().issue({
        principal: humanPrincipal('proj'),
        projectId: 'proj',
        threadId: 'thread-a',
        profile,
        stillPermitted: () => true,
      })
      // Release a grant that should not exist, so a failure cannot hang the run.
      await assert.rejects(
        attempt.then((grant) => {
          grants.push(grant)
        }),
        /only for contained local executions/,
      )
    }
    assert.deepEqual(readdirSync(stateDir), [])
    assert.deepEqual(records, [])
  })

  it('limits every grant to reads and GraphQL queries', async () => {
    const grant = await issue()
    assert.deepEqual(grant.grant.network?.methods, ['GET', 'HEAD'])
    assert.equal((await call(grant, { method: 'GET' })).status, 200)
    assert.equal(
      (await call(grant, { method: 'POST', path: '/repos/o/r/issues', body: '{}' })).status,
      403,
    )
    assert.equal((await call(grant, { method: 'DELETE', path: '/repos/o/r' })).status, 403)
    const mutation = JSON.stringify({
      query: 'mutation { addStar(input: {}) { clientMutationId } }',
    })
    assert.equal(
      (await call(grant, { method: 'POST', path: '/graphql', body: mutation })).status,
      403,
    )
    const query = JSON.stringify({ query: 'query { viewer { login } }' })
    assert.equal((await call(grant, { method: 'POST', path: '/graphql', body: query })).status, 200)
    assert.deepEqual(
      upstreamCalls.map((c) => `${c.method} ${c.url}`),
      ['GET https://api.github.com/user', 'POST https://api.github.com/graphql'],
    )
  })

  it('never follows a redirect, so the credential stays with GitHub', async () => {
    upstreamStatus = 302
    upstreamHeaders = [['location', 'https://codeload.github.com/o/r/tar.gz/main']]
    const grant = await issue()
    const reply = await call(grant, { path: '/repos/o/r/tarball/main' })
    assert.equal(reply.status, 302)
    assert.equal(reply.headers['location'], 'https://codeload.github.com/o/r/tar.gz/main')
    assert.equal(upstreamCalls.length, 1)
  })

  it('records the grant, each use and each refusal without the token', async () => {
    const grant = await issue()
    await call(grant)
    await call(grant, { host: 'evil.example' })
    assert.deepEqual(
      records.map((r) => `${r.kind}:${r.verdict}`),
      ['execution-grant:allowed', 'credential-use:allowed', 'network-access:blocked'],
    )
    for (const record of records) {
      assert.equal(record.principalId, 'human:local')
      assert.equal(record.runtime, 'local/contained')
      assert.equal(record.source, GITHUB_CREDENTIAL_REF)
    }
    assert.equal(records[0]?.scope, 'github-api-read')
    assert.deepEqual(records[1]?.reasons, ['status 200', 'bytes out 0', 'bytes in 19'])
    assert.equal(JSON.stringify(records).includes(CANARY), false)
    assert.equal(JSON.stringify(records).includes(grant.env.GH_TOKEN), false)
  })

  it('refuses a method the grant does not name before reading any body', async () => {
    const grant = await issue()
    const pending = stalledRequest(grant, 'POST', '/repos/o/r/issues')
    // The promised body never comes, so the refusal must not wait for it.
    const answer = await pending.waitFor(/is not a read/, 2_000)
    assert.match(answer, /HTTP\/1\.1 403/)
    pending.socket.destroy()
    assert.equal(upstreamCalls.length, 0)
  })

  it('answers 429 past the in-flight cap and 408 to a body that never arrives', async () => {
    requestTimeoutMs = 300
    const grant = await issue()
    const stalled = Array.from({ length: GITHUB_GRANT_MAX_CONCURRENT_REQUESTS }, () =>
      stalledRequest(grant, 'POST', '/graphql'),
    )
    await Promise.all(stalled.map((pending) => pending.waitFor(/100 Continue/, 2_000)))
    const refused = await call(grant)
    assert.equal(refused.status, 429)
    for (const pending of stalled) {
      assert.match(await pending.waitFor(/HTTP\/1\.1 408/, 5_000), /408/)
      await pending.closed
    }
    // Timed-out requests no longer count against the cap.
    assert.equal((await call(grant)).status, 200)
    assert.deepEqual(
      upstreamCalls.map((c) => `${c.method} ${c.url}`),
      ['GET https://api.github.com/user'],
    )
  })

  it('caps requests in flight across every grant, not only per grant', async () => {
    requestTimeoutMs = 300
    // One broker issues every grant, so they share its cap.
    const shared = broker()
    const issueFrom = async (threadId: string): Promise<IssuedGitHubGrant> => {
      const grant = await shared.issue({
        principal: humanPrincipal('proj'),
        projectId: 'proj',
        threadId,
        profile: { kind: 'local', containment: 'contained' },
        stillPermitted: () => permitted,
      })
      grants.push(grant)
      return grant
    }
    const busy = await issueFrom('thread-a')
    const other = await issueFrom('thread-b')
    const stalled = Array.from({ length: GITHUB_BROKER_MAX_CONCURRENT_REQUESTS }, () =>
      stalledRequest(busy, 'POST', '/graphql'),
    )
    await Promise.all(stalled.map((pending) => pending.waitFor(/100 Continue/, 2_000)))
    // A second command's grant is under its own cap but not the broker's.
    assert.equal((await call(other)).status, 429)
    for (const pending of stalled) {
      await pending.waitFor(/HTTP\/1\.1 408/, 5_000)
      await pending.closed
    }
    assert.equal((await call(other)).status, 200)
  })

  it('frees the slots of upstream requests that never settle', async () => {
    upstreamTimeoutMs = 300
    upstreamHangs = true
    const shared = broker()
    const issueFrom = async (threadId: string): Promise<IssuedGitHubGrant> => {
      const grant = await shared.issue({
        principal: humanPrincipal('proj'),
        projectId: 'proj',
        threadId,
        profile: { kind: 'local', containment: 'contained' },
        stillPermitted: () => permitted,
      })
      grants.push(grant)
      return grant
    }
    const busy = await issueFrom('thread-a')
    const other = await issueFrom('thread-b')
    const allReached = upstreamReached(GITHUB_BROKER_MAX_CONCURRENT_REQUESTS)
    const stuck = Array.from({ length: GITHUB_BROKER_MAX_CONCURRENT_REQUESTS }, () => call(busy))
    await allReached
    // While they hang, they hold every broker-wide slot.
    assert.equal((await call(other)).status, 429)
    for (const reply of await Promise.all(stuck)) assert.equal(reply.status, 504)
    assert.ok(upstreamCalls.every((sent) => sent.signal.aborted))
    assert.ok(
      records.some(
        (r) => r.kind === 'network-access' && r.reasons?.includes('upstream request timed out'),
      ),
    )
    upstreamHangs = false
    assert.equal((await call(other)).status, 200)
  })

  it('holds a slot until a client takes its reply, and drops a client that never does', async () => {
    upstreamTimeoutMs = 500
    // Far larger than a socket buffer, so an unread reply stays queued here.
    upstreamBody = Buffer.alloc(8 * 1024 * 1024, 'a')
    const shared = broker()
    const issueFrom = async (threadId: string): Promise<IssuedGitHubGrant> => {
      const grant = await shared.issue({
        principal: humanPrincipal('proj'),
        projectId: 'proj',
        threadId,
        profile: { kind: 'local', containment: 'contained' },
        stillPermitted: () => permitted,
      })
      grants.push(grant)
      return grant
    }
    const busy = await issueFrom('thread-a')
    const other = await issueFrom('thread-b')
    const allReached = upstreamReached(GITHUB_BROKER_MAX_CONCURRENT_REQUESTS)
    // The broker records each relayed read once its slot is free again.
    const relayed = (): number => records.filter((r) => r.kind === 'credential-use').length
    const allFreed = new Promise<void>((resolve) => {
      onRecord = (): void => {
        if (relayed() >= GITHUB_BROKER_MAX_CONCURRENT_REQUESTS) resolve()
      }
    })
    const unread = Array.from({ length: GITHUB_BROKER_MAX_CONCURRENT_REQUESTS }, () =>
      unreadRequest(busy),
    )
    try {
      await allReached
      // Every reply is relayed but none taken, so every broker-wide slot is held.
      assert.equal((await call(other)).status, 429)
      assert.equal(relayed(), 0)
      // At the deadline the broker drops the clients and frees their slots.
      await allFreed
      upstreamBody = Buffer.from('{"login":"octocat"}')
      assert.equal((await call(other)).status, 200)
    } finally {
      for (const socket of unread) socket.destroy()
    }
  })

  it('aborts its upstream requests when a grant is released', async () => {
    upstreamHangs = true
    const grant = await issue()
    const reached = upstreamReached(1)
    const pending = call(grant).catch(() => null)
    await reached
    await grant.release()
    assert.equal(upstreamCalls[0]?.signal.aborted, true)
    await pending
  })

  it('reads GraphQL only as a checked POST body', async () => {
    const grant = await issue()
    const query = JSON.stringify({ query: 'query { viewer { login } }' })
    assert.equal(
      (await call(grant, { method: 'GET', path: '/graphql?query=%7Bviewer%7Blogin%7D%7D' })).status,
      403,
    )
    assert.equal(
      (await call(grant, { method: 'POST', path: '/graphql?query=x', body: query })).status,
      403,
    )
    assert.equal(upstreamCalls.length, 0)
  })

  it('refuses dot segments, which the relay URL would resolve past the checks', async () => {
    const grant = await issue()
    // Each would normalise to GET /graphql (or another path) upstream.
    for (const path of [
      '/x/../graphql?query=mutation%7Bx%7D',
      '/x/%2e%2e/graphql?query=mutation%7Bx%7D',
      '/./user',
      '/repos//x',
      '/x\\..\\graphql',
    ]) {
      assert.equal((await call(grant, { method: 'GET', path })).status, 403, path)
    }
    assert.equal(upstreamCalls.length, 0)
    assert.equal((await call(grant, { method: 'GET', path: '/user' })).status, 200)
  })

  it('answers 502 rather than buffering an oversized upstream response', async () => {
    const grant = await issue()
    upstreamError = new UpstreamResponseTooLargeError()
    assert.equal((await call(grant, { method: 'GET', path: '/user' })).status, 502)
  })

  it('withdraws a live grant once what allowed it is turned off', async () => {
    const grant = await issue()
    assert.equal((await call(grant, { method: 'GET', path: '/user' })).status, 200)
    permitted = false
    assert.equal((await call(grant, { method: 'GET', path: '/user' })).status, 401)
    assert.equal(upstreamCalls.length, 1)
    permitted = true
    assert.equal((await call(grant, { method: 'GET', path: '/user' })).status, 200)
  })

  it('forwards neither a method override nor a body encoding', async () => {
    const grant = await issue()
    const reply = await call(grant, {
      headers: {
        'x-http-method-override': 'DELETE',
        'content-encoding': 'gzip',
        accept: 'application/vnd.github+json',
      },
    })
    assert.equal(reply.status, 200)
    const [sent] = upstreamCalls
    assert.ok(sent)
    assert.equal(sent.method, 'GET')
    assert.equal(sent.headers['x-http-method-override'], undefined)
    assert.equal(sent.headers['content-encoding'], undefined)
    assert.equal(sent.headers['accept'], 'application/vnd.github+json')
  })

  it('writes a bounded number of audit lines per grant and counts the rest', async () => {
    const grant = await issue()
    const extra = 3
    for (let index = 0; index < GITHUB_GRANT_AUDIT_LINES_PER_KIND + extra; index += 1) {
      await call(grant)
      await call(grant, { host: 'evil.example' })
    }
    const count = (kind: string): number => records.filter((r) => r.kind === kind).length
    assert.equal(count('credential-use'), GITHUB_GRANT_AUDIT_LINES_PER_KIND)
    assert.equal(count('network-access'), GITHUB_GRANT_AUDIT_LINES_PER_KIND)
    await grant.release()
    assert.deepEqual(
      records.slice(-2).map((r) => `${r.kind}:${r.verdict}:${r.subject}`),
      [
        `network-access:blocked:${String(extra)} more refused requests`,
        `credential-use:allowed:${String(extra)} more relayed requests`,
      ],
    )
    assert.equal(records.at(-1)?.principalId, 'human:local')
  })

  it('serves a real gh client whose environment never sees the token', async (t) => {
    const gh = ['/usr/local/bin/gh', '/opt/homebrew/bin/gh', '/usr/bin/gh'].find(existsSync)
    if (!gh) {
      t.skip('gh is not installed')
      return
    }
    const grant = await issue()
    const home = mkdtempSync(join(tmpdir(), 'copse-gh-home-'))
    try {
      const env = { PATH: process.env['PATH'] ?? '', HOME: home, ...grant.env }
      const output = await new Promise<string>((resolve, reject) => {
        execFile(gh, ['api', '/user', '--jq', '.login'], { env }, (error, stdout, stderr) => {
          if (error) reject(new Error(`${error.message}\n${stderr}`))
          else resolve(stdout)
        })
      })
      assert.equal(output.trim(), 'octocat')
      assert.equal(upstreamCalls[0]?.headers['authorization'], `token ${CANARY}`)
      assert.equal(JSON.stringify(env).includes(CANARY), false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('readCappedBody', () => {
  it('returns a body within the limit', async () => {
    const body = await readCappedBody(new Response(new Uint8Array(8).fill(65)), 8)
    assert.equal(body.toString(), 'AAAAAAAA')
  })

  it('stops reading once the decoded body passes the limit', async () => {
    let pulled = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller): void {
        pulled += 1
        controller.enqueue(new Uint8Array(4))
      },
    })
    await assert.rejects(
      readCappedBody(new Response(stream), 10),
      (error) => error instanceof UpstreamResponseTooLargeError,
    )
    // It cancelled the stream rather than draining an endless body.
    assert.ok(pulled < 10)
  })
})
