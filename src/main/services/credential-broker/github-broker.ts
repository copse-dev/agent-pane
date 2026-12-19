/**
 * Per-execution GitHub credential broker (`docs/plans/execution-runtime-security.md`,
 * R2 and binding decision 5).
 *
 * The workload never receives the user's GitHub token. Each execution gets its
 * own grant: a private directory holding a unix socket and a gh config that
 * points `http_unix_socket` at it, plus a random capability the child presents
 * as `GH_TOKEN`. gh then speaks plain HTTP over that socket; the broker checks
 * the capability, the target host, that the method is a read and that a
 * GraphQL body is a query, then replays the request to `https://api.github.com`
 * with the real token attached in this process. The capability is worthless
 * anywhere else: a leaked copy cannot authenticate to GitHub, and another
 * execution's capability does not open this socket's grant.
 *
 * Every grant is read-only, and only a contained local execution gets one. A
 * command outside the sandbox is not brokered at all (shell-permissions.md).
 *
 * The broker never follows a redirect, so the credential is never sent to a
 * redirect target; the client receives the 3xx and follows it without it.
 * Every grant, request and refusal is recorded on the thread spine by opaque
 * credential reference — never the token, never request or response bodies.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  runtimeProfileId,
  type ExecutionGrant,
  type ExecutionPrincipal,
  type RuntimeProfile,
} from '@shared/threads/execution-runtime.ts'
import type { RecordDecisionInput } from '../security/decision-log-store.ts'
import { parseGraphqlQuery, parseRestEndpoint } from '../github/gh-api-read.ts'
import { isRecord } from '@shared/unknown-value.ts'

/** The only origin this broker attaches a GitHub credential for. */
export const GITHUB_API_HOST = 'api.github.com'
const GITHUB_API_ORIGIN = `https://${GITHUB_API_HOST}`

/** Opaque identity of the credential the broker attaches; recorded instead of the value. */
export const GITHUB_CREDENTIAL_REF = 'github:user-login'

/** Env keys through which a raw GitHub token could reach a child. */
export const GITHUB_TOKEN_ENV_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
] as const

const READ_ONLY_METHODS = ['GET', 'HEAD'] as const

/** A grant outlives its process only if the process outlives this. */
export const GITHUB_GRANT_TTL_MS = 60 * 60_000

/** Largest request body the broker buffers (GraphQL documents, REST JSON). */
const MAX_REQUEST_BYTES = 1024 * 1024
/**
 * Largest decoded upstream response the main process will hold for one
 * request. With {@link GITHUB_BROKER_MAX_CONCURRENT_REQUESTS} in flight across
 * all grants that bounds the broker's buffering at 256 MiB; ordinary API JSON
 * is far smaller.
 */
export const MAX_UPSTREAM_RESPONSE_BYTES = 16 * 1024 * 1024

/** The upstream request outlived its deadline and was aborted. */
export class UpstreamTimeoutError extends Error {
  constructor() {
    super('upstream request timed out')
    this.name = 'UpstreamTimeoutError'
  }
}

/** The upstream response exceeded {@link MAX_UPSTREAM_RESPONSE_BYTES}. */
export class UpstreamResponseTooLargeError extends Error {
  constructor() {
    super('GitHub response is larger than the broker relays')
  }
}

/**
 * Requests one grant serves at once. Each may buffer a body of up to
 * {@link MAX_REQUEST_BYTES} in the main process, so a contained command cannot
 * hold more than this many megabytes; a request beyond the cap gets a 429.
 */
export const GITHUB_GRANT_MAX_CONCURRENT_REQUESTS = 16

/**
 * Requests the broker serves at once across every live grant. Grants are
 * issued per execution, so without this the main process's buffering would
 * grow with the number of concurrent contained commands; with it the whole
 * broker holds at most this many requests, each bounded by
 * {@link MAX_UPSTREAM_RESPONSE_BYTES}.
 */
export const GITHUB_BROKER_MAX_CONCURRENT_REQUESTS = 16

/** How long a client has to send a request's headers and body before a 408. */
export const GITHUB_BROKER_REQUEST_TIMEOUT_MS = 30_000

/**
 * How long one upstream request, body included, may take before the broker
 * aborts it and answers 504, and then how long the client has to take the
 * relayed body before its connection is dropped. Without either, a stalled
 * upstream or a client that stops reading would hold its slot in
 * {@link GITHUB_BROKER_MAX_CONCURRENT_REQUESTS} for good.
 */
export const GITHUB_BROKER_UPSTREAM_TIMEOUT_MS = 60_000

/**
 * Audit lines of each kind (`credential-use`, `network-access`) one grant
 * writes to the thread's spine. Past this the broker only counts, and
 * releasing the grant writes one summary line per kind with the count.
 */
export const GITHUB_GRANT_AUDIT_LINES_PER_KIND = 20

/** Request headers never forwarded upstream. */
const DROPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'proxy-authorization',
  'proxy-connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  // The body goes upstream exactly as the broker checked it, and a
  // method-override header cannot turn a read into a write.
  'content-encoding',
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
])

/** Response headers that describe the upstream framing, not the body we relay. */
const DROPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'keep-alive',
])

export interface UpstreamRequest {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: Buffer
  /** Aborted at the request's deadline or when its grant is released. */
  readonly signal: AbortSignal
}

export interface UpstreamResponse {
  readonly status: number
  readonly headers: readonly (readonly [string, string])[]
  readonly body: Buffer
}

export interface GitHubBrokerDependencies {
  /** Host-side lookup of the user's GitHub token; null when there is none. */
  resolveToken: () => Promise<string | null>
  /** Send one request upstream. Must not follow redirects. */
  upstream: (request: UpstreamRequest) => Promise<UpstreamResponse>
  record: (input: RecordDecisionInput) => void
  now: () => number
  /**
   * Private parent directory for per-grant sockets and gh config. No sandbox
   * profile may grant writes to it or its children: a contained command that
   * could rename a grant directory could swap in another execution's config.
   */
  stateDir: () => string
  /** Deadline for a request's headers and body ({@link GITHUB_BROKER_REQUEST_TIMEOUT_MS}). */
  requestTimeoutMs: number
  /** Deadline for one upstream request ({@link GITHUB_BROKER_UPSTREAM_TIMEOUT_MS}). */
  upstreamTimeoutMs: number
}

/** A read-only grant for one contained local execution, matching `gh_api_read`. */
export interface GitHubGrantRequest {
  readonly principal: ExecutionPrincipal
  readonly projectId: string
  readonly threadId: string
  /** Must be a contained local profile; the broker refuses any other. */
  readonly profile: RuntimeProfile
  /**
   * Re-checked on every request: false once the user has withdrawn what
   * allowed the grant (the broker setting, or `gh_api_read` running
   * unprompted), so a long-lived child loses access then, not at expiry.
   */
  readonly stillPermitted: () => boolean
}

export interface IssuedGitHubGrant {
  readonly grant: ExecutionGrant
  /** Env overlay for the child: a private gh config and the capability. */
  readonly env: { readonly GH_TOKEN: string; readonly GH_CONFIG_DIR: string }
  /** The unix socket the child must be allowed to connect to. */
  readonly socketPath: string
  /** The grant's private directory (socket and gh config), which the child must be able to read. */
  readonly configDir: string
  /** Close the socket, revoke the capability and remove the grant's files. Idempotent. */
  readonly release: () => Promise<void>
}

export async function fetchUpstream(request: UpstreamRequest): Promise<UpstreamResponse> {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(request.body && request.body.length > 0 ? { body: new Uint8Array(request.body) } : {}),
    redirect: 'manual',
    signal: request.signal,
  })
  return {
    status: response.status,
    headers: [...response.headers.entries()],
    body: await readCappedBody(response, MAX_UPSTREAM_RESPONSE_BYTES),
  }
}

/**
 * Resolve once `res` has handed its last byte to the socket or its connection
 * has closed. A client that has not read the body by `timeoutMs` has its
 * connection destroyed, which frees the queued bytes.
 */
function deliveredOrDropped(res: ServerResponse, timeoutMs: number): Promise<void> {
  if (res.writableFinished || res.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer)
      res.off('finish', done)
      res.off('close', done)
      resolve()
    }
    const timer = setTimeout(() => {
      res.destroy()
      done()
    }, timeoutMs)
    res.once('finish', done)
    res.once('close', done)
  })
}

/** Read a response body, cancelling it once it passes `limit` decoded bytes. */
export async function readCappedBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel()
      throw new UpstreamResponseTooLargeError()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

function capabilityMatches(header: string | undefined, capability: Buffer): boolean {
  if (!header) return false
  const match = /^(?:token|bearer)\s+(\S+)$/i.exec(header.trim())
  const presented = Buffer.from(match?.[1] ?? '', 'utf8')
  return presented.length === capability.length && timingSafeEqual(presented, capability)
}

function requestHost(request: IncomingMessage): string {
  return (request.headers.host ?? '').toLowerCase().replace(/:443$/, '')
}

async function readBody(request: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_REQUEST_BYTES) return null
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/** Whether a read-only grant may send this `POST /graphql` body: only a query document. */
function isReadOnlyGraphqlQuery(body: Buffer): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(body.toString('utf8'))
  } catch {
    return false
  }
  if (!isRecord(parsed)) return false
  const query = parsed['query']
  return typeof query === 'string' && parseGraphqlQuery(query).ok
}

function refuse(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ message: `Copse credential broker: ${message}` }))
}

export function createGitHubCredentialBroker(dependencies: GitHubBrokerDependencies): {
  issue: (request: GitHubGrantRequest) => Promise<IssuedGitHubGrant>
} {
  // Shared by every grant this broker issues; see GITHUB_BROKER_MAX_CONCURRENT_REQUESTS.
  let brokerInFlight = 0
  return {
    issue: async (request): Promise<IssuedGitHubGrant> => {
      // A command outside the sandbox is not brokered; refuse here as well as
      // in the spawn layer, so no caller can hand one a grant.
      if (request.profile.kind !== 'local' || request.profile.containment !== 'contained') {
        throw new Error('GitHub grants are only for contained local executions')
      }
      const dir = await mkdtemp(join(dependencies.stateDir(), 'gh-'))
      const socketPath = join(dir, 'broker.sock')
      const capabilityText = randomBytes(32).toString('base64url')
      const capability = Buffer.from(capabilityText, 'utf8')
      const grant: ExecutionGrant = {
        principalId: request.principal.id,
        projectId: request.projectId,
        threadId: request.threadId,
        turnId: '',
        operation: 'github-api-read',
        network: { origins: [GITHUB_API_ORIGIN], methods: [...READ_ONLY_METHODS] },
        credentialRef: GITHUB_CREDENTIAL_REF,
        expiresAt: dependencies.now() + GITHUB_GRANT_TTL_MS,
        remembered: false,
      }
      const runtime = runtimeProfileId(request.profile)
      const audit = {
        projectId: request.projectId,
        threadId: request.threadId,
        principalId: request.principal.id,
        principalKind: request.principal.kind,
        runtime,
        source: GITHUB_CREDENTIAL_REF,
      } satisfies Partial<RecordDecisionInput>
      let revoked = false
      let inFlight = 0
      // Aborted when the grant is released, so a stalled request ends with it.
      const upstreamControllers = new Set<AbortController>()

      // A contained loop can make requests for the grant's whole hour, so the
      // spine gets the first few lines of each kind and then one count.
      const audited = { 'credential-use': 0, 'network-access': 0 }
      const unrecorded = { 'credential-use': 0, 'network-access': 0 }
      const recordEffect = (input: RecordDecisionInput & { kind: keyof typeof audited }): void => {
        if (audited[input.kind] >= GITHUB_GRANT_AUDIT_LINES_PER_KIND) {
          unrecorded[input.kind] += 1
          return
        }
        audited[input.kind] += 1
        dependencies.record(input)
      }
      const recordUnrecordedCounts = (): void => {
        const refused = unrecorded['network-access']
        if (refused > 0) {
          dependencies.record({
            ...audit,
            kind: 'network-access',
            actor: 'system',
            verdict: 'blocked',
            subject: `${String(refused)} more refused requests`,
            reasons: [`only the first ${String(GITHUB_GRANT_AUDIT_LINES_PER_KIND)} are listed`],
          })
        }
        const relayed = unrecorded['credential-use']
        if (relayed > 0) {
          dependencies.record({
            ...audit,
            kind: 'credential-use',
            actor: 'system',
            verdict: 'allowed',
            subject: `${String(relayed)} more relayed requests`,
            scope: grant.operation,
            reasons: [`only the first ${String(GITHUB_GRANT_AUDIT_LINES_PER_KIND)} are listed`],
          })
        }
      }

      const block = (
        response: ServerResponse,
        status: number,
        subject: string,
        why: string,
      ): void => {
        recordEffect({
          ...audit,
          kind: 'network-access',
          actor: 'system',
          verdict: 'blocked',
          subject,
          reasons: [why],
        })
        refuse(response, status, why)
      }

      const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const method = (req.method ?? 'GET').toUpperCase()
        const host = requestHost(req)
        const path = req.url ?? '/'
        const subject = `${method} ${host || '(no host)'}`
        if (!capabilityMatches(req.headers.authorization, capability)) {
          block(res, 401, subject, 'this command did not present its own GitHub access key')
          return
        }
        if (revoked || dependencies.now() >= grant.expiresAt) {
          block(res, 401, subject, 'grant expired or revoked')
          return
        }
        if (!request.stillPermitted()) {
          block(res, 401, subject, 'grant withdrawn: GitHub reads are no longer allowed unprompted')
          return
        }
        if (host !== GITHUB_API_HOST || !path.startsWith('/')) {
          block(res, 403, subject, `destination not in grant: ${host || '(none)'}`)
          return
        }
        // Decide the method before buffering anything. GraphQL goes only as a
        // POST body checked below: no GET, no query string.
        const graphqlBody = method === 'POST' && path === '/graphql'
        const allowed: readonly string[] = READ_ONLY_METHODS
        if (path.split('?')[0] === '/graphql' && !graphqlBody) {
          block(res, 403, subject, 'read-only grant: GraphQL is read only as a POST query')
          return
        }
        // Every other path must be a plain REST path, checked as `gh_api_read`
        // checks its endpoint. The relay URL is parsed, so a `.`/`..` segment
        // (or its percent-encoding) would otherwise reach a path the checks
        // above never saw, such as GraphQL over GET.
        if (!graphqlBody) {
          const endpoint = parseRestEndpoint(path)
          if (!endpoint.ok) {
            block(res, 403, subject, `not a plain GitHub API path: ${endpoint.error}`)
            return
          }
        }
        if (!allowed.includes(method) && !graphqlBody) {
          block(res, 403, subject, `read-only grant: ${method} is not a read`)
          return
        }
        if (inFlight >= GITHUB_GRANT_MAX_CONCURRENT_REQUESTS) {
          block(res, 429, subject, 'too many requests at once for this grant')
          return
        }
        if (brokerInFlight >= GITHUB_BROKER_MAX_CONCURRENT_REQUESTS) {
          block(res, 429, subject, 'too many GitHub requests at once across commands')
          return
        }
        inFlight += 1
        brokerInFlight += 1
        try {
          await relay(req, res, method, path, subject, graphqlBody)
        } finally {
          inFlight -= 1
          brokerInFlight -= 1
        }
      }

      const relay = async (
        req: IncomingMessage,
        res: ServerResponse,
        method: string,
        path: string,
        subject: string,
        graphqlBody: boolean,
      ): Promise<void> => {
        const body = await readBody(req)
        if (body === null) {
          block(res, 413, subject, 'request body too large')
          return
        }
        if (graphqlBody && !isReadOnlyGraphqlQuery(body)) {
          block(res, 403, subject, 'read-only grant: POST is not a read')
          return
        }
        const token = await dependencies.resolveToken()
        if (!token) {
          block(res, 503, subject, 'no GitHub login available to attach')
          return
        }
        const headers: Record<string, string> = {}
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined || DROPPED_REQUEST_HEADERS.has(name)) continue
          headers[name] = Array.isArray(value) ? value.join(', ') : value
        }
        headers['authorization'] = `token ${token}`
        let upstream: UpstreamResponse
        const controller = new AbortController()
        upstreamControllers.add(controller)
        let timer: NodeJS.Timeout | undefined
        // Race the deadline rather than trust the upstream to honour the
        // signal, so the request's slot is freed on time either way.
        const deadline = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(new UpstreamTimeoutError())
          }, dependencies.upstreamTimeoutMs)
        })
        try {
          upstream = await Promise.race([
            dependencies.upstream({
              url: `${GITHUB_API_ORIGIN}${path}`,
              method,
              headers,
              ...(body.length > 0 ? { body } : {}),
              signal: controller.signal,
            }),
            deadline,
          ])
        } catch (error) {
          if (error instanceof UpstreamTimeoutError) {
            block(res, 504, subject, 'upstream request timed out')
          } else {
            block(
              res,
              502,
              subject,
              error instanceof UpstreamResponseTooLargeError
                ? 'upstream response too large to relay'
                : 'upstream request failed',
            )
          }
          return
        } finally {
          clearTimeout(timer)
          upstreamControllers.delete(controller)
        }
        for (const [name, value] of upstream.headers) {
          if (!DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) res.appendHeader(name, value)
        }
        res.setHeader('content-length', String(upstream.body.length))
        res.writeHead(upstream.status)
        res.end(method === 'HEAD' ? undefined : upstream.body)
        // Hold this request's slots until the body has left the process, so a
        // client that stops reading cannot queue response after response here.
        await deliveredOrDropped(res, dependencies.upstreamTimeoutMs)
        recordEffect({
          ...audit,
          kind: 'credential-use',
          actor: 'system',
          verdict: 'allowed',
          subject,
          scope: grant.operation,
          reasons: [
            `status ${String(upstream.status)}`,
            `bytes out ${String(body.length)}`,
            `bytes in ${String(upstream.body.length)}`,
          ],
        })
      }

      // Node answers 408 and closes the connection when the headers and body
      // have not both arrived by the deadline, so a stalled client cannot pin
      // a buffered body in this process.
      const server: Server = createServer(
        {
          headersTimeout: dependencies.requestTimeoutMs,
          requestTimeout: dependencies.requestTimeoutMs,
          connectionsCheckingInterval: Math.min(1_000, dependencies.requestTimeoutMs),
        },
        (req, res) => {
          handle(req, res).catch(() => {
            if (!res.headersSent) refuse(res, 500, 'internal error')
            else res.destroy()
          })
        },
      )
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(socketPath, () => {
            server.off('error', reject)
            resolve()
          })
        })
        await writeFile(join(dir, 'config.yml'), `http_unix_socket: ${socketPath}\n`, {
          mode: 0o600,
        })
      } catch (error) {
        // A socket path past the platform's limit fails here; leave nothing behind.
        server.close()
        await rm(dir, { recursive: true, force: true })
        throw error
      }

      dependencies.record({
        ...audit,
        kind: 'execution-grant',
        actor: 'system',
        verdict: 'allowed',
        subject: `${grant.operation} ${GITHUB_API_HOST}`,
        scope: grant.operation,
        reasons: [
          `methods ${READ_ONLY_METHODS.join(',')} + GraphQL query`,
          `expires ${new Date(grant.expiresAt).toISOString()}`,
        ],
      })

      let released: Promise<void> | null = null
      return {
        grant,
        socketPath,
        configDir: dir,
        env: { GH_CONFIG_DIR: dir, GH_TOKEN: capabilityText },
        release: (): Promise<void> => {
          released ??= (async (): Promise<void> => {
            revoked = true
            for (const controller of upstreamControllers) controller.abort()
            recordUnrecordedCounts()
            await new Promise<void>((resolve) => {
              server.close(() => {
                resolve()
              })
              server.closeAllConnections()
            })
            await rm(dir, { recursive: true, force: true })
          })()
          return released
        },
      }
    },
  }
}
