import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { decodeWithSchema, safeJsonParse } from '@copse/std/safe-json.ts'
import { isChatGptPlanModel } from '@copse/llm/chatgpt-plan.ts'
import type { ContainerRunProgress, ThreadContainerRecord } from '@shared/types/container-run.ts'
import type { SubagentMessage } from '@shared/types'
import { errorMessage } from '@shared/errors.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { localSocketPath, serveLocalLine, type LocalLineClient } from '../local-socket.ts'
import type {
  ContainerProviderPlan,
  resolveContainerProvider,
} from '../providers/container-provider.ts'
import { DEPENDENCY_INSTALL_ORIGINS } from './guest-install.ts'
import { decodeGuestTranscript } from './guest-transcript.ts'
import type {
  RunThreadOptions,
  runThreadInContainer,
  ThreadContainerRequest,
} from './thread-container.ts'
import type { WorkerPhase } from './worker-events.ts'
import type { ApprovalRequest, ApprovalResponse } from '../approval.ts'
import {
  guestApprovalRequest,
  receivedAnswer,
  runApprovalAnswerSchema,
  type RunApprovalAnswer,
  type RunAttendance,
  FOLLOW_UP_LIMIT,
} from './run-control.ts'
import {
  workerCapabilitiesSchema,
  type WorkerCapabilities,
} from '../worker-protocol/worker-capabilities.ts'

/**
 * The host side of one container run, in a process of its own
 * (`docs/plans/local-turn-worker.md`, "Container runs").
 *
 * The app arms the run and hands this process only what it can say in plain
 * data. The process resolves the provider itself from the profile, so no key
 * travels through argv, the environment or a file, and refuses to run when the
 * network access it arrives at is not what the user armed. It then owns the
 * guest's stdio link, the egress broker and host inference until the run ends,
 * and reports progress over a local line (`local-socket.ts`).
 */

/** What a run needs besides its provider: all of it plain data. */
export type ContainerRunBase = Omit<
  ThreadContainerRequest,
  | 'model'
  | 'provider'
  | 'hostInference'
  | 'contextWindow'
  | 'apiKey'
  | 'acp'
  | 'egressResolve'
  | 'runtimesDir'
  | 'maxSteps'
>

/**
 * What the app showed for the run when it started it, kept by the host so an
 * app relaunched mid-run can show the same run again.
 */
export type ContainerRunHostDisplay = Omit<
  ContainerRunProgress,
  'runtimeId' | 'phase' | 'finishedAt' | 'log' | 'warnings' | 'record' | 'error'
>

export interface ContainerRunHostRequest {
  runtimeId: string
  projectId: string
  display: ContainerRunHostDisplay
  /** The user's model selection, as the app resolved it. */
  model: string
  useAgentLogin: boolean
  base: ContainerRunBase
}

/**
 * The run host's line (`harness-worker-roadmap.md`, R2). `hello` exchanges
 * versions, as on the turn host's line, and the host says what it can run. A
 * host from before `hello` drops it unread, so an app still follows a run
 * that an older version started; `attach` and `stop` need no hello first.
 */
export const CONTAINER_RUN_HOST_PROTOCOL = 2

/**
 * From this protocol on, a host takes follow-ups and decides which of a
 * transcript's messages are the user's (R5 step 3). An older host relays the
 * guest's roles as the guest wrote them.
 */
export const RUN_HOST_FOLLOW_UPS_PROTOCOL = 2

export type AppToRunHost =
  | { t: 'hello'; version: string; protocol: number }
  | { t: 'attach' }
  | { t: 'stop' }
  /** This window answers the run's questions, or stops answering them (R5). */
  | { t: 'attend'; on: boolean }
  | { t: 'approval-answer'; id: number; response: RunApprovalAnswer }
  /** A follow-up for the running guest's next turn (R5 step 3). */
  | { t: 'follow-up'; id: number; text: string }

export type RunHostToApp =
  | {
      t: 'hello'
      version: string
      protocol: number
      pid: number
      capabilities: WorkerCapabilities
    }
  | {
      t: 'state'
      phase: WorkerPhase | null
      log: string[]
      /** What the turn has come to so far, for a window that attaches mid-run (R5). */
      transcript?: SubagentMessage[] | undefined
    }
  | { t: 'log'; line: string }
  /** What the turn has come to so far, about once a second while it moves. */
  | { t: 'transcript'; messages: SubagentMessage[] }
  | { t: 'phase'; phase: WorkerPhase }
  | { t: 'done'; record: ThreadContainerRecord }
  | { t: 'failed'; error: string }
  /** Whether a window answers the run's questions; sent to every attached app. */
  | { t: 'attendance'; on: boolean }
  /** A question from the guest, to the attending window only, already cut to what it may show. */
  | { t: 'approval'; id: number; request: ApprovalRequest }
  | { t: 'approval-cancel'; id: number }
  /** Whether the guest took that client's follow-up. */
  | { t: 'follow-up-taken'; id: number; taken: boolean }

const approvalId = z.number().int().nonnegative()

export const appToRunHostSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('hello'), version: z.string().max(128), protocol: z.number().int() }),
  z.object({ t: z.literal('attach') }),
  z.object({ t: z.literal('stop') }),
  z.object({ t: z.literal('attend'), on: z.boolean() }),
  z.object({
    t: z.literal('approval-answer'),
    id: approvalId,
    response: runApprovalAnswerSchema,
  }),
  z.object({
    t: z.literal('follow-up'),
    id: approvalId,
    text: z.string().min(1).max(FOLLOW_UP_LIMIT),
  }),
])

const phaseSchema = z.enum(['installing', 'running', 'collecting'])

// The record comes from this user's own host, written by the same code that
// writes it in the app; the envelope is checked, the record is not.
const doneSchema = z.object({
  t: z.literal('done'),
  record: z.custom<ThreadContainerRecord>((value) => isRecord(value)),
})
const failedSchema = z.object({ t: z.literal('failed'), error: z.string() })
// Bounded by the host already (`run-control.ts`); read with the transcript
// file's own decoder, which keeps only the fields a card shows.
const transcriptSchema = z.unknown().transform((value, ctx): SubagentMessage[] => {
  const messages = decodeGuestTranscript(value)
  if (messages === null) {
    ctx.addIssue({ code: 'custom', message: 'not a transcript' })
    return z.NEVER
  }
  return messages
})

export const runHostToAppSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    version: z.string().max(128),
    protocol: z.number().int(),
    pid: z.number().int(),
    capabilities: workerCapabilitiesSchema,
  }),
  z.object({
    t: z.literal('state'),
    phase: phaseSchema.nullable(),
    log: z.array(z.string()),
    transcript: transcriptSchema.optional(),
  }),
  z.object({ t: z.literal('log'), line: z.string() }),
  z.object({ t: z.literal('transcript'), messages: transcriptSchema }),
  z.object({ t: z.literal('phase'), phase: phaseSchema }),
  doneSchema,
  failedSchema,
  z.object({ t: z.literal('attendance'), on: z.boolean() }),
  z.object({
    t: z.literal('approval'),
    id: approvalId,
    // The host already cut it to what a window shows (`guestApprovalRequest`).
    request: z.unknown().transform((value, ctx) => {
      const request = guestApprovalRequest(value)
      if (request === null) {
        ctx.addIssue({ code: 'custom', message: 'not an approval request' })
        return z.NEVER
      }
      return request
    }),
  }),
  z.object({ t: z.literal('approval-cancel'), id: approvalId }),
  z.object({ t: z.literal('follow-up-taken'), id: approvalId, taken: z.boolean() }),
])

const runHostEndSchema = z.discriminatedUnion('t', [doneSchema, failedSchema])

/** How a run ended, as its host reports it. */
export type RunHostEnd = Extract<RunHostToApp, { t: 'done' | 'failed' }>

export const containerRunHostRequestSchema = z.object({
  runtimeId: z.string().regex(/^run-[\w-]+$/),
  projectId: z.string().min(1),
  model: z.string().min(1),
  useAgentLogin: z.boolean(),
  display: z.custom<ContainerRunHostDisplay>(
    (value) => isRecord(value) && typeof value['threadId'] === 'string',
  ),
  base: z.custom<ContainerRunBase>(
    (value) =>
      isRecord(value) &&
      typeof value['workspace'] === 'string' &&
      typeof value['prompt'] === 'string' &&
      Array.isArray(value['egressAllowlist']),
  ),
})

/** The origins a run may reach: what its provider needs, and installs if asked for. */
export function armedEgress(plan: ContainerProviderPlan, installDependencies: boolean): string[] {
  return [...new Set([...plan.egress, ...(installDependencies ? DEPENDENCY_INSTALL_ORIGINS : [])])]
}

/** The run's full request, with the provider the plan resolved. */
export function withProvider(
  base: ContainerRunBase,
  plan: ContainerProviderPlan,
): ThreadContainerRequest {
  return {
    ...base,
    model: plan.model,
    ...(plan.mode === 'host-inference'
      ? { hostInference: plan.hostInference, contextWindow: plan.contextWindow }
      : { acp: plan.harness }),
    // The key stays in memory: the runner hands it to the guest over the
    // container's stdio link (decision A17).
    ...(plan.apiKey ? { apiKey: plan.apiKey } : {}),
  }
}

/**
 * Whether a run on `model` can have its host side outside the app. A ChatGPT
 * plan sign-in can rotate its refresh token when host inference refreshes it,
 * and a host on a read-only profile could not save the new one.
 */
export function canHostOutsideApp(model: string): boolean {
  return !isChatGptPlanModel(model)
}

/**
 * What a run host can run: one container run, whose guest runs Copse's loop or
 * an external coding agent, with every command inside the container (its
 * `sandbox`). It never
 * holds a ChatGPT sign-in (`canHostOutsideApp`) or a plugin runtime.
 */
export const CONTAINER_RUN_HOST_CAPABILITIES: WorkerCapabilities = {
  roles: ['container-run'],
  models: { chatgptPlan: false, externalAgents: true, remoteAgents: false },
  pluginRuntimes: false,
  sandbox: true,
  browserTools: false,
}

export function runHostSocketPath(userDataPath: string, runtimeId: string): string {
  return localSocketPath(userDataPath, 'container-run', runtimeId)
}

/** Where a live host says who it is, so a relaunched app can find it. */
export function runHostFilePath(userDataPath: string, runtimeId: string): string {
  return join(userDataPath, 'container-hosts', `${runtimeId}.json`)
}

/** `container-hosts/<runtime>.json`: a live host, as a relaunched app finds it. */
export interface RunHostFile {
  pid: number
  socket: string
  runtimeId: string
  projectId: string
  display: ContainerRunHostDisplay
  /**
   * Set by a host that ended with no app to tell (Copse was closed): how the
   * run ended, for the next launch to settle it from.
   */
  ended?: RunHostEnd
}

/**
 * A host file as a relaunched app finds it: `live` is still serving its run,
 * `ended` finished it with nobody attached, and `lost` ended without saying
 * how (killed, or the machine went down), leaving its cleanup undone.
 */
export interface ListedRunHost extends RunHostFile {
  state: 'live' | 'ended' | 'lost'
}

const runHostFileSchema = z.object({
  pid: z.number().int().positive(),
  socket: z.string().min(1),
  runtimeId: z.string().regex(/^run-[\w-]+$/),
  projectId: z.string().min(1),
  display: z.custom<ContainerRunHostDisplay>(
    (value) =>
      isRecord(value) &&
      typeof value['threadId'] === 'string' &&
      typeof value['prompt'] === 'string',
  ),
  ended: runHostEndSchema.optional(),
})

function processAlive(pid: number): boolean {
  process.kill(pid, 0)
  return true
}

function classifyRunHost(
  { ended, ...file }: z.infer<typeof runHostFileSchema>,
  alive: (pid: number) => boolean,
): ListedRunHost {
  if (ended) return { ...file, ended, state: 'ended' }
  try {
    return { ...file, state: alive(file.pid) ? 'live' : 'lost' }
  } catch (error) {
    // Only ESRCH confirms exit. An inconclusive check must preserve the run.
    return { ...file, state: isRecord(error) && error['code'] === 'ESRCH' ? 'lost' : 'live' }
  }
}

// Re-read just the original host. A missing or partially rewritten record
// during shutdown is not proof of exit. Never discard it on a retry.
export async function readRunHost(
  userDataPath: string,
  runtimeId: string,
  alive: (pid: number) => boolean = processAlive,
): Promise<ListedRunHost | null> {
  const text = await readFile(runHostFilePath(userDataPath, runtimeId), 'utf8').catch(() => null)
  if (text === null) return null
  const file = safeJsonParse(text, decodeWithSchema(runHostFileSchema))
  if (!file || file.runtimeId !== runtimeId) return null
  return classifyRunHost(file, alive)
}

/**
 * The host files in this profile, for a relaunched app to follow or settle.
 * An unreadable file is removed; the others stay until the app has settled
 * their run (`forgetRunHost`).
 */
export async function listRunHosts(
  userDataPath: string,
  alive: (pid: number) => boolean = processAlive,
): Promise<ListedRunHost[]> {
  const dir = join(userDataPath, 'container-hosts')
  let names: string[]
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const hosts: ListedRunHost[] = []
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.request.json')) continue
    const path = join(dir, name)
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch {
      continue
    }
    const parsed = safeJsonParse(text, decodeWithSchema(runHostFileSchema))
    if (parsed === null) await rm(path, { force: true })
    else if (name === `${parsed.runtimeId}.json`) hosts.push(classifyRunHost(parsed, alive))
  }
  return hosts
}

/** Remove a host file once its run is settled. */
export async function forgetRunHost(userDataPath: string, runtimeId: string): Promise<void> {
  await rm(runHostFilePath(userDataPath, runtimeId), { force: true })
}

export interface RunHostDependencies {
  resolve: typeof resolveContainerProvider
  run: typeof runThreadInContainer
  socketPath: string
  hostFile: string
  log: (line: string) => void
  /** How long to keep serving the result for an app that has not read it. */
  lingerMs?: number
  /** Fires when this process is told to end (SIGTERM, SIGHUP, SIGINT): stop the run. */
  signal?: AbortSignal
  /** The app version this host was built as, said in its hello. */
  version?: string
}

export type RunHostOutcome =
  | { status: 'done'; record: ThreadContainerRecord }
  | { status: 'failed'; error: string }

const LOG_TAIL = 60

function sameOrigins(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a)
  const right = new Set(b)
  return left.size === right.size && [...left].every((origin) => right.has(origin))
}

/** Run one container run's host side, serving its progress until it ends. */
export async function hostContainerRun(
  request: ContainerRunHostRequest,
  deps: RunHostDependencies,
): Promise<RunHostOutcome> {
  const { base, runtimeId } = request
  const stop = new AbortController()
  let phase: WorkerPhase | null = null
  let log: string[] = []
  let transcript: SubagentMessage[] = []
  let sendFollowUp: ((text: string) => Promise<boolean>) | null = null
  let final: Extract<RunHostToApp, { t: 'done' | 'failed' }> | null = null
  const app = { attached: false }
  // Whether an attached app was sent how the run ended.
  let delivered = false
  const attendance = new RunHostAttendance((message) => {
    server.broadcast(message)
  })

  const server = await serveLocalLine<AppToRunHost, RunHostToApp>(
    deps.socketPath,
    appToRunHostSchema,
    (message, client) => {
      if (message.t === 'attend') {
        attendance.attend(client, message.on)
        return
      }
      if (message.t === 'approval-answer') {
        attendance.answer(client, message.id, receivedAnswer(message.response))
        return
      }
      if (message.t === 'follow-up') {
        const { id } = message
        void (sendFollowUp ? sendFollowUp(message.text) : Promise.resolve(false)).then((taken) => {
          client.send({ t: 'follow-up-taken', id, taken })
        })
        return
      }
      if (message.t === 'hello') {
        client.send({
          t: 'hello',
          version: deps.version ?? 'unknown',
          protocol: CONTAINER_RUN_HOST_PROTOCOL,
          pid: process.pid,
          capabilities: CONTAINER_RUN_HOST_CAPABILITIES,
        })
        return
      }
      if (message.t === 'stop') {
        deps.log(`${runtimeId}: stop asked for`)
        stop.abort()
        return
      }
      // Join before the reply, so the state and the lines after it arrive in order.
      app.attached = true
      client.join()
      attendance.joined(client)
      client.send({ t: 'state', phase, log, transcript })
      client.send({ t: 'attendance', on: attendance.attended() })
      if (final !== null) {
        client.send(final)
        delivered = true
      }
    },
    (client) => {
      attendance.left(client)
    },
  )
  // An app that leaves, or never attaches, is not a stop: a relaunched app
  // follows the run again from the host file. A signal to this process is.
  const onSignal = (): void => {
    deps.log(`${runtimeId}: signalled; stopping`)
    stop.abort()
  }
  if (deps.signal?.aborted === true) onSignal()
  else deps.signal?.addEventListener('abort', onSignal, { once: true })
  await mkdir(join(deps.hostFile, '..'), { recursive: true, mode: 0o700 })
  const hostFile: RunHostFile = {
    pid: process.pid,
    socket: deps.socketPath,
    runtimeId,
    projectId: request.projectId,
    display: request.display,
  }
  await writeFile(deps.hostFile, JSON.stringify(hostFile), { mode: 0o600 })

  let outcome: RunHostOutcome
  try {
    if (stop.signal.aborted) throw new Error('Stopped before the run started')
    if (!canHostOutsideApp(request.model)) {
      throw new Error('A run on a ChatGPT plan model runs in the app')
    }
    const plan = await deps.resolve(request.model, {
      useAgentLogin: request.useAgentLogin,
      ...(base.threadId !== undefined ? { threadId: base.threadId } : {}),
    })
    if (!sameOrigins(armedEgress(plan, base.installDependencies === true), base.egressAllowlist)) {
      throw new Error(
        "The run's network access changed after you started it; start the run again to review it",
      )
    }
    const record = await deps.run(withProvider(base, plan), {
      runtimeId,
      onLog: (line): void => {
        log = [...log, line].slice(-LOG_TAIL)
        server.broadcast({ t: 'log', line })
      },
      onPhase: (next): void => {
        phase = next
        server.broadcast({ t: 'phase', phase: next })
      },
      onTranscript: (messages): void => {
        transcript = messages
        server.broadcast({ t: 'transcript', messages })
      },
      onFollowUps: (send): void => {
        sendFollowUp = send
      },
      signal: stop.signal,
      attendance,
    } satisfies RunThreadOptions)
    outcome = { status: 'done', record }
    final = { t: 'done', record }
  } catch (error) {
    outcome = { status: 'failed', error: errorMessage(error) }
    final = { t: 'failed', error: outcome.error }
  }
  attendance.close()
  deps.signal?.removeEventListener('abort', onSignal)
  deps.log(
    outcome.status === 'failed'
      ? `${runtimeId}: failed: ${outcome.error}`
      : `${runtimeId}: ${outcome.status}`,
  )
  if (server.joined() > 0) delivered = true
  server.broadcast(final)

  // Serve the result until the app has read it: it may still be connecting when
  // a run fails early. The record is on disk either way.
  const deadline = Date.now() + (deps.lingerMs ?? 30_000)
  while ((!app.attached || server.joined() > 0) && Date.now() < deadline) await delay(100)
  await server.close()
  if (delivered) await rm(deps.hostFile, { force: true })
  else {
    // Nobody heard how it ended (the app was closed): leave that for the next
    // launch to settle the run from.
    const ended: RunHostFile = { ...hostFile, ended: final }
    await writeFile(deps.hostFile, JSON.stringify(ended), { mode: 0o600 })
  }
  return outcome
}

/**
 * Which attached window answers the run's questions (R5 step 1): the last one
 * that said it would, until it says otherwise or goes away. Its questions go
 * to that window alone; every window hears whether one is answering.
 */
export class RunHostAttendance implements RunAttendance {
  private attendant: LocalLineClient<RunHostToApp> | null = null
  private readonly members = new Set<LocalLineClient<RunHostToApp>>()
  private readonly listeners = new Set<(attended: boolean) => void>()
  private readonly asked = new Map<
    number,
    { client: LocalLineClient<RunHostToApp>; resolve: (response: ApprovalResponse) => void }
  >()
  private nextId = 1
  private readonly broadcast: (message: RunHostToApp) => void

  constructor(broadcast: (message: RunHostToApp) => void) {
    this.broadcast = broadcast
  }

  attended(): boolean {
    return this.attendant !== null
  }

  subscribe(listener: (attended: boolean) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** A window attached; only an attached window can attend. */
  joined(client: LocalLineClient<RunHostToApp>): void {
    this.members.add(client)
  }

  left(client: LocalLineClient<RunHostToApp>): void {
    this.members.delete(client)
    if (this.attendant === client) this.change(null)
  }

  attend(client: LocalLineClient<RunHostToApp>, on: boolean): void {
    if (!this.members.has(client)) return
    if (on) {
      if (this.attendant !== client) this.change(client)
    } else if (this.attendant === client) this.change(null)
  }

  ask(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalResponse> {
    const client = this.attendant
    if (client === null || signal.aborted) {
      return Promise.resolve({ approved: false, remember: false, resolution: 'unavailable' })
    }
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve) => {
      this.asked.set(id, { client, resolve })
      signal.addEventListener(
        'abort',
        () => {
          if (!this.asked.delete(id)) return
          client.send({ t: 'approval-cancel', id })
          resolve({ approved: false, remember: false, resolution: 'unavailable' })
        },
        { once: true },
      )
      client.send({ t: 'approval', id, request })
    })
  }

  /** An answer counts only from the window that was asked. */
  answer(client: LocalLineClient<RunHostToApp>, id: number, response: ApprovalResponse): void {
    const entry = this.asked.get(id)
    if (entry?.client !== client) return
    this.asked.delete(id)
    entry.resolve(response)
  }

  /** The run ended: nobody attends it any more. */
  close(): void {
    this.listeners.clear()
    for (const [id, entry] of this.asked) {
      entry.client.send({ t: 'approval-cancel', id })
      entry.resolve({ approved: false, remember: false, resolution: 'unavailable' })
    }
    this.asked.clear()
    this.attendant = null
  }

  private change(next: LocalLineClient<RunHostToApp> | null): void {
    const was = this.attendant !== null
    const previous = this.attendant
    this.attendant = next
    // A window that stops attending takes its open questions down; whoever
    // attends next is asked again as the guest asks again.
    for (const [id, entry] of this.asked) {
      if (entry.client !== previous) continue
      this.asked.delete(id)
      entry.client.send({ t: 'approval-cancel', id })
      entry.resolve({ approved: false, remember: false, resolution: 'unavailable' })
    }
    this.broadcast({ t: 'attendance', on: next !== null })
    if (was !== (next !== null)) for (const listener of this.listeners) listener(next !== null)
  }
}
