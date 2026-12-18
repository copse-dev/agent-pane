import { z } from 'zod'
import { askUserParamsSchema } from '@copse/agent/ask-user-format.ts'
import {
  connectLocalLine,
  localSocketPath,
  serveLocalLine,
  type LocalLineClient,
  type LocalLineConnection,
  type LocalLineFailure,
  type LocalLineServer,
} from '../local-socket.ts'
import type { StreamChunk, TranscriptSnapshot, TranscriptStamp } from '@shared/types'
import type { LLMMessage, LLMTool, ProviderStreamChunk } from '@copse/llm/wire-types.ts'
import { providerStreamChunkSchema } from '@copse/llm/provider-stream-schema.ts'
import { REASONING_LEVELS, type ReasoningLevel } from '@copse/llm/model-parameters.ts'
import { inferenceRequestSchema } from '../container-runtime/host-inference-wire.ts'
import {
  providerDescriptionSchema,
  type ProviderDescription,
} from '../providers/provider-description.ts'
import type { ThreadPromptCommand, ThreadPromptResult } from '@shared/thread-prompt.ts'
import type { AskUserRequest, AskUserResult } from '../ask-user.ts'
import {
  supervisedTaskMetaSchema,
  type SupervisedTaskMeta,
} from '@shared/supervisor/task-schema.ts'
import type { HostTaskCall, HostTaskCallResult } from './host-task-records.ts'
import type { HostTaskOp } from './host-tasks.ts'
import type { GuardedYoloPhase } from '@shared/types/guarded-yolo.ts'
import type { ApprovalRequest, ApprovalResponse } from '../approval.ts'
import type { QueueEntry } from '../diff-queue.ts'
import type {
  ProfileStoreChange,
  ProfileStorePrior,
} from '../turn-worker/read-only-profile-store.ts'
import type { SshPromptRequest, SshPromptResponse } from '../ssh-workspace/ssh-prompt.ts'
import { reviewedTurnSchema, type ReviewedTurn } from './reviewed-turn.ts'
import {
  workerCapabilitiesSchema,
  type WorkerCapabilities,
} from '../worker-protocol/worker-capabilities.ts'

/**
 * The line between the app and the resident turn host
 * (`docs/plans/local-turn-worker.md`, "Every turn in a turn host").
 *
 * One local line per profile (`local-socket.ts`), newline-delimited JSON. It
 * extends the per-turn worker's line (`turn-worker-socket.ts`) to many threads
 * and adds the verbs a turn needs when it starts in the host rather than being
 * handed over at quit:
 *
 * - `hello` exchanges versions, and the host says what it can run
 *   (`worker-capabilities.ts`). An app sends turns only to a host of its own
 *   version, and only turns the host said it can run; a host of another
 *   version finishes what it has and retires.
 * - `dispatch` starts a turn: the same project, thread and raw payload the
 *   window sends main on `agent:run`, with what main's protected review
 *   decided (`reviewed-turn.ts`): the approved prompt, the history and plan
 *   frozen before review, and the bubble acceptance may keep. The host answers `accepted` once the
 *   thread is claimed, or `refused` with a reason, then `ended` when the turn
 *   is over. A refused turn runs in the app as before.
 * - `attach` joins the stream: every chunk and snapshot of every thread the host
 *   runs, in the order an in-process turn reaches the window. An app that
 *   sends no prompt to another thread (a client-only app) says
 *   `threadPrompts: false`, so a host turn learns that before it makes a
 *   subthread; an app that leaves it out sends them.
 * - `stop` aborts one thread's turn, as the Stop button does in-process.
 * - `status` asks what became of a dispatch by its operation id, for an app
 *   that lost the answer. A repeated `dispatch` of an id it has seen gets the
 *   same answer and never runs the turn twice.
 * - `approval`, `review-diff`, `ssh-prompt` and `ask-user` ask the window to
 *   answer a prompt a host turn raised: an approval, a staged edit for the diff
 *   panel, an SSH password or host-key question, or the agent's own questions
 *   (`ask_user`). Each has its own `-answer` back.
 *   A prompt waits however long no app is attached, and is asked again of every
 *   app that attaches; `approval-cancel` takes any of them down once it no
 *   longer needs an answer.
 * - `shell-output` mirrors a host turn's live command output to the window's
 *   terminal pane, as the app's own shell output sink does for its turns.
 * - `instruction-activation` tells the app which nested instruction files a
 *   host turn activated, for Settings → Sources.
 * - `store-write` carries a change a host turn made to a shared profile store
 *   (settings, config) to the app, which owns those files and applies it.
 *   `profile-changed` tells the host the app wrote the profile, so it reads it
 *   again before its next turn starts.
 * - `attached` ends the host's answer to `attach`: every write the host kept for
 *   an app while none was attached came before it (R6 step 1), so an app that
 *   has it holds the profile as the host left it.
 *
 * - `tasks` (on attach, before `attached`) and `task` (each change) carry the
 *   background tasks the host's turns started, which the host records
 *   (`host-tasks.ts`); `task-op` cancels or retries one, answered by
 *   `task-op-answer`. `task-call` and `task-changed` remain for a host of an
 *   earlier version, which kept its tasks in the app. An app that does not
 *   know these messages drops them, so the protocol version is unchanged.
 *
 * - `guarded-yolo` (both ways) keeps a thread's Guarded YOLO phase the same in
 *   the app, where the user arms and disables it, and in the host, where the
 *   turn that activates it runs (`security/guarded-yolo.ts`). The app sends
 *   each change, and every armed or active thread after `attached`; the host
 *   forgets its own on `attach`, as a restart of the app ends the mode. The
 *   host sends each change its turns make; the app takes only the activation
 *   of a grant it armed.
 *
 * - `test-scenario` (e2e builds only) sets, releases, clears or reads a scripted
 *   model scenario in the host, where host turns claim their responses; the
 *   host answers `test-scenario-result`. A release build's host refuses it.
 *
 * - `infer` asks the app to make a model call for a worker that holds no keys
 *   (`host-inference-relay.ts`); the app streams the reply as `infer-chunk`,
 *   then `infer-end` or `infer-error`, with `infer-alive` each minute while
 *   it is still working on one. `infer-cancel` stops it. A `dispatch` may
 *   carry `keys` the user leased this host for the turn: its calls for those
 *   models are made here with them, until the turn ends or they expire.
 *
 * Written for any transport: nothing here assumes the two ends share a machine
 * beyond the profile path (`harness-worker-roadmap.md` R2).
 */

export const TURN_HOST_PROTOCOL = 5

export type AppToHost =
  | {
      t: 'hello'
      version: string
      protocol: number
      /** Only asking: a host of another version does not retire for it. */
      probe?: boolean | undefined
    }
  | {
      t: 'dispatch'
      id: string
      projectId: string
      threadId: string
      payload: string
      reviewed: ReviewedTurn
      /** Keys the user leased this host for the turn, so it runs with the app away. */
      keys?: HostKeyLease | undefined
    }
  | {
      t: 'attach'
      /**
       * False: this app does not send one thread's prompt to another (a
       * client-only app). Left out, as an older app does, it does.
       */
      threadPrompts?: boolean | undefined
    }
  | { t: 'stop'; threadId: string; reason?: 'quit' | undefined }
  /** A quit that keeps no turns: stop every turn the host runs, then say `stopped-all`. */
  | { t: 'stop-all'; reason: 'quit' }
  /** A turn of the thread runs in the app: let its external agent go, if idle. */
  | { t: 'release-agent'; id: string; threadId: string }
  /** Whether the thread's agent is gone from the app; false while it still works. */
  | { t: 'agent-released'; id: string; released: boolean }
  | { t: 'status'; id: string }
  | { t: 'approval-answer'; id: string; response: HostApprovalAnswer }
  | { t: 'review-diff-answer'; id: string; approved: boolean }
  | { t: 'ssh-prompt-answer'; id: string; response: SshPromptResponse }
  | { t: 'profile-changed' }
  /** The thread's Guarded YOLO phase in the app: the host takes it as its own. */
  | { t: 'guarded-yolo'; threadId: string; phase: GuardedYoloPhase }
  /** Every kept write up to `seq` is saved (or refused); the host may forget them. */
  | { t: 'store-write-saved'; seq: number }
  | { t: 'test-scenario'; id: string; op: TestScenarioOp }
  | { t: 'thread-prompt-answer'; id: string; result: ThreadPromptResult }
  | { t: 'ask-user-answer'; id: string; result: AskUserResult }
  | { t: 'task-call-answer'; id: string; result: HostTaskCallResult }
  | { t: 'task-changed'; task: SupervisedTaskMeta }
  /** Cancel or retry one of the host's background tasks (the Background tasks control). */
  | { t: 'task-op'; id: string; op: HostTaskOp; projectId: string; taskId: string }
  | {
      t: 'process'
      id: string
      op: HostProcessOp
      processId: string
      projectId: string
      threadId: string
    }
  | { t: 'processes'; id: string }
  | { t: 'infer-chunk'; id: string; chunk: ProviderStreamChunk }
  | { t: 'infer-end'; id: string }
  | { t: 'infer-error'; id: string; error: string }
  | { t: 'infer-alive'; id: string }

/**
 * One model a leased key is for: the provider the app resolved for it, and the
 * key the user gave this host for that provider (`harness-worker-roadmap.md`
 * R3 step 4).
 */
export interface LeasedRoute {
  model: string
  description: ProviderDescription
  apiKey: string
}

/** Keys a host holds for one turn, in memory only, until it ends or they expire. */
export interface HostKeyLease {
  /** Epoch ms after which the host makes no call with them. */
  expiresAt: number
  routes: LeasedRoute[]
}

/** The most models one turn's lease names, and the longest key it carries. */
export const LEASED_ROUTES_MAX = 16
export const LEASED_KEY_MAX = 4_096

/** One leased model as a dispatch carries it; the app checks a route against it before sending. */
export const leasedRouteSchema = z.object({
  model: z.string().min(1).max(512),
  description: providerDescriptionSchema,
  apiKey: z.string().min(1).max(LEASED_KEY_MAX),
})

/** The provider settings a relayed model call is made with (`BuildProviderOptions`). */
export interface RelayedProviderOptions {
  reasoning?: ReasoningLevel | undefined
  maxReasoning?: ReasoningLevel | undefined
  maxOutputTokens?: number | undefined
}

/** A worker's model call, which the app makes with its own keys. */
export interface HostInferRequest {
  t: 'infer'
  id: string
  /** The thread whose turn makes the call. */
  threadId: string
  model: string
  promptCacheKey?: string | undefined
  providerOptions: RelayedProviderOptions
  messages: LLMMessage[]
  tools: LLMTool[]
  options?:
    | {
        toolChoice?: { name: string } | undefined
        compactAtTokens?: number | undefined
        suppressReasoning?: boolean | undefined
      }
    | undefined
}

/** A scripted model scenario operation, for e2e builds (`mock-script.ts`). */
export type TestScenarioOp =
  | { kind: 'set'; scenarioId: string; scenario: unknown; scope?: string | undefined }
  | { kind: 'release'; scenarioId: string; hold: string }
  | { kind: 'clear' }
  | { kind: 'status'; scenarioId: string }

/** Where a scripted scenario stands (`mockScenarioStatus`). */
export interface TestScenarioStatus {
  complete: boolean
  turn: number
  response: number
  waitingFor: string | null
  cancelledTurns: number
  errors: string[]
}

/** The host's answer to a `test-scenario`: the scenario's status, or why it failed. */
export interface TestScenarioResult {
  status?: TestScenarioStatus | undefined
  error?: string | undefined
}

/** The part of an approval answer that crosses the line. */
export interface HostApprovalAnswer {
  approved: ApprovalResponse['approved']
  remember: ApprovalResponse['remember']
  grantScope?: ApprovalResponse['grantScope'] | undefined
  /** How the window's prompt settled, for the host's log; absent is the user's answer. */
  resolution?: ApprovalResponse['resolution'] | undefined
  /** The device that answered, when not this computer's window. */
  device?: { id: string; label: string; source?: 'plugin-client' | undefined } | undefined
}

/**
 * A host turn's prompt to another thread (\`send_thread_prompt\`, a subthread
 * start): the window submits it, as for an in-process turn (\`thread-prompts.ts\`).
 */
export type HostThreadPromptCommand = Omit<ThreadPromptCommand, 'id' | 'expiresAt'>

/**
 * What the app asks of a host turn's background command: stop it, whether it
 * still runs (at the app's start), or its retained output.
 */
export type HostProcessOp = 'stop' | 'alive' | 'logs'

/**
 * A command a host turn started, for the Process Manager: the app's own
 * `ps` sample finds its descendants, but only the host knows its thread.
 */
export interface HostProcessRoot {
  pid: number
  label: string
  type: 'Background task' | 'Command'
  threadId: string
  projectId: string
}

export interface HostProcessLogs {
  logs: string
  running: boolean
}

/** What became of a dispatch, by its operation id. */
export type DispatchState = 'running' | 'ended' | 'refused' | 'unknown'

export type HostToApp =
  | {
      t: 'hello'
      version: string
      protocol: number
      pid: number
      capabilities?: WorkerCapabilities | undefined
    }
  | { t: 'accepted'; id: string; threadId: string }
  | {
      t: 'refused'
      id: string
      threadId: string
      reason: string
      /**
       * Why, for the app to act on: `thread-busy` while another turn holds the
       * thread. Older hosts send none, and a reader treats a code it does not
       * know as none.
       */
      code?: string | undefined
    }
  | { t: 'ended'; id: string; threadId: string; error?: string | undefined }
  | { t: 'status'; id: string; state: DispatchState }
  | { t: 'chunk'; threadId: string; chunk: StreamChunk; stamp?: TranscriptStamp | undefined }
  | { t: 'snapshot'; snapshot: TranscriptSnapshot }
  | { t: 'approval'; id: string; projectId: string; threadId: string; request: ApprovalRequest }
  | { t: 'review-diff'; id: string; projectId: string; threadId: string; entry: QueueEntry }
  | {
      t: 'ssh-prompt'
      id: string
      projectId: string
      threadId: string
      request: SshPromptRequest
    }
  | {
      t: 'thread-prompt'
      id: string
      projectId: string
      threadId: string
      command: HostThreadPromptCommand
    }
  | { t: 'task-call'; id: string; projectId: string; threadId: string; call: HostTaskCall }
  /** Every background task the host holds, sent on attach before `attached`. */
  | { t: 'tasks'; tasks: SupervisedTaskMeta[] }
  /** One of the host's background tasks changed. */
  | { t: 'task'; task: SupervisedTaskMeta }
  /** The task after a `task-op`; null when the host has no such task. */
  | { t: 'task-op-answer'; id: string; task: SupervisedTaskMeta | null }
  | { t: 'ask-user'; id: string; projectId: string; threadId: string; request: AskUserRequest }
  | { t: 'taken'; projectId: string; threadId: string }
  | { t: 'process-result'; id: string; ok: boolean; logs?: HostProcessLogs | null | undefined }
  | { t: 'processes-result'; id: string; processes: HostProcessRoot[] }
  | HostInferRequest
  | { t: 'infer-cancel'; id: string }
  /** Every turn running when `stop-all` came has ended. */
  | { t: 'stopped-all' }
  /** Whether the thread's agent is gone from the host; false while it still works. */
  | { t: 'agent-released'; id: string; released: boolean }
  /** A turn the host started itself runs the thread's agent: let the app's go, if idle. */
  | { t: 'release-agent'; id: string; threadId: string; projectId?: string | undefined }
  | { t: 'approval-cancel'; id: string }
  | {
      t: 'store-write'
      store: string
      changes: ProfileStoreChange[]
      /** Set on a write kept while no app was attached: say `store-write-saved` once saved. */
      seq?: number | undefined
    }
  | { t: 'attached' }
  /** A host turn changed the thread's Guarded YOLO phase (it activated an armed grant). */
  | { t: 'guarded-yolo'; threadId: string; phase: GuardedYoloPhase }
  | { t: 'shell-output'; chunk: string; taskId: string | null }
  | { t: 'instruction-activation'; projectKey: string; threadId: string; names: string[] }
  | ({ t: 'test-scenario-result'; id: string } & TestScenarioResult)

const id = z.string().min(1).max(256)
const guardedYoloPhaseSchema = z.enum(['off', 'armed', 'active'])
const storePriorSchema = z
  .object({ value: z.unknown() })
  .partial()
  .transform((prior): ProfileStorePrior => ('value' in prior ? { value: prior.value } : {}))

export const appToHostSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    version: z.string().max(128),
    protocol: z.number().int(),
    probe: z.boolean().optional(),
  }),
  z.object({
    t: z.literal('dispatch'),
    id,
    projectId: id,
    threadId: id,
    // The raw `agent:run` payload; the host parses it as main does.
    payload: z.string(),
    // What main's protected review decided; the host runs no human prompt without it.
    reviewed: reviewedTurnSchema,
    keys: z
      .object({
        expiresAt: z.number().int().positive(),
        routes: z.array(leasedRouteSchema).max(LEASED_ROUTES_MAX),
      })
      .optional(),
  }),
  z.object({ t: z.literal('attach'), threadPrompts: z.boolean().optional() }),
  z.object({ t: z.literal('stop'), threadId: id, reason: z.literal('quit').optional() }),
  z.object({ t: z.literal('release-agent'), id, threadId: id }),
  z.object({ t: z.literal('agent-released'), id, released: z.boolean() }),
  z.object({ t: z.literal('stop-all'), reason: z.literal('quit') }),
  z.object({ t: z.literal('status'), id }),
  z.object({
    t: z.literal('approval-answer'),
    id,
    response: z.object({
      approved: z.boolean(),
      remember: z.boolean(),
      grantScope: z.enum(['once', 'turn-tree']).optional(),
      resolution: z.enum(['user', 'timeout', 'window-closed', 'unavailable']).optional(),
      device: z
        .object({
          id: z.string().max(200),
          label: z.string().max(200),
          source: z.literal('plugin-client').optional(),
        })
        .optional(),
    }),
  }),
  z.object({ t: z.literal('review-diff-answer'), id, approved: z.boolean() }),
  z.object({
    t: z.literal('ssh-prompt-answer'),
    id,
    response: z
      .object({ value: z.string().max(64_000), remember: z.boolean().optional() })
      .transform(({ value, remember }): SshPromptResponse =>
        remember === undefined ? { value } : { value, remember },
      ),
  }),
  z.object({ t: z.literal('profile-changed') }),
  z.object({ t: z.literal('guarded-yolo'), threadId: id, phase: guardedYoloPhaseSchema }),
  z.object({ t: z.literal('store-write-saved'), seq: z.number().int().nonnegative() }),
  z.object({
    t: z.literal('task-call-answer'),
    id,
    result: z.union([
      z.object({ error: z.string().max(4_000) }),
      z.object({ task: supervisedTaskMetaSchema.nullable() }),
    ]),
  }),
  z.object({ t: z.literal('task-changed'), task: supervisedTaskMetaSchema }),
  z.object({
    t: z.literal('task-op'),
    id,
    op: z.enum(['cancel', 'retry']),
    projectId: id,
    taskId: id,
  }),
  z.object({
    t: z.literal('process'),
    id,
    op: z.enum(['stop', 'alive', 'logs']),
    processId: id,
    projectId: id,
    threadId: id,
  }),
  z.object({ t: z.literal('processes'), id }),
  // Made by the app's own provider for a call this worker asked for.
  z.object({ t: z.literal('infer-chunk'), id, chunk: providerStreamChunkSchema }),
  z.object({ t: z.literal('infer-end'), id }),
  z.object({ t: z.literal('infer-error'), id, error: z.string().max(8_000) }),
  z.object({ t: z.literal('infer-alive'), id }),
  z.object({
    t: z.literal('ask-user-answer'),
    id,
    result: z
      .object({
        answers: z.array(z.string().max(1_000_000)).max(1_000),
        cancelled: z.literal(true).optional(),
        timedOut: z.literal(true).optional(),
        deferred: z.literal(true).optional(),
      })
      .transform(({ answers, cancelled, timedOut, deferred }): AskUserResult => ({
        answers,
        ...(cancelled ? { cancelled } : {}),
        ...(timedOut ? { timedOut } : {}),
        ...(deferred ? { deferred } : {}),
      })),
  }),
  z.object({
    t: z.literal('thread-prompt-answer'),
    id,
    result: z.discriminatedUnion('ok', [
      z.object({ ok: z.literal(true), queued: z.boolean() }),
      z.object({ ok: z.literal(false), error: z.string().max(2_000) }),
    ]),
  }),
  z.object({
    t: z.literal('test-scenario'),
    id,
    op: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('set'),
          scenarioId: id,
          scenario: z.unknown(),
          scope: id.optional(),
        })
        .transform(({ scope, ...op }): TestScenarioOp => ({
          ...op,
          ...(scope === undefined ? {} : { scope }),
        })),
      z.object({ kind: z.literal('release'), scenarioId: id, hold: id }),
      z.object({ kind: z.literal('clear') }),
      z.object({ kind: z.literal('status'), scenarioId: id }),
    ]),
  }),
])

const objectLike = <T>(): z.ZodType<T> =>
  z.custom<T>((value) => typeof value === 'object' && value !== null)

/** The fields of a host turn's task call the app reads before its supervisor does. */
const hostTaskCallShape = z.discriminatedUnion('op', [
  z.looseObject({
    op: z.literal('adopt'),
    input: z.looseObject({ projectId: id, threadId: id, handler: id }),
    processHandle: id,
  }),
  z.looseObject({ op: z.literal('complete'), projectId: id, taskId: id }),
  z.looseObject({ op: z.literal('fail'), projectId: id, taskId: id, reason: z.string() }),
  z.looseObject({ op: z.literal('cancel'), projectId: id, taskId: id }),
])

/** A host turn's `ask_user` request, checked as the tool checks its own arguments. */
const askUserRequestSchema = askUserParamsSchema
  .extend({
    presentation: z.object({ kind: z.literal('actions'), title: z.string().max(1_000) }).optional(),
  })
  .transform(({ questions, presentation }): AskUserRequest => ({
    questions,
    ...(presentation === undefined ? {} : { presentation }),
  }))

/** The fields of a host turn's thread prompt the app reads before the window does. */
const threadPromptCommandShape = z.looseObject({
  sourceThreadId: id,
  projectId: id,
  text: z.string().max(1_000_000),
  thread: z.looseObject({ id }),
})

/**
 * A host turn's thread prompt and task call, checked by the fields the app
 * reads first. Exported with those shapes so the published schema can say
 * what the checks accept (`worker-protocol-document.ts`).
 */
export const hostThreadPromptCommandSchema = z.custom<HostThreadPromptCommand>(
  (value) => threadPromptCommandShape.safeParse(value).success,
)
export const hostTaskCallSchema = z.custom<HostTaskCall>(
  (value) => hostTaskCallShape.safeParse(value).success,
)
export const HOST_CHECKED_SHAPES: ReadonlyMap<z.core.$ZodType, z.ZodType> = new Map<
  z.core.$ZodType,
  z.ZodType
>([
  [hostThreadPromptCommandSchema, threadPromptCommandShape],
  [hostTaskCallSchema, hostTaskCallShape],
])

// Chunks and snapshots come from this user's own host, written by the same
// code that writes them in-process; the envelope is checked, the payload is not.
/**
 * A worker's model call. Both ends check it: the worker before it sends, so a
 * call too big for the line fails at once instead of being dropped, and the
 * app before it spends anything on it. The messages are those a container
 * run's guest may send (`host-inference-wire.ts`), with room for a long thread.
 */
/**
 * The model calls a worker keeps open at once; it holds later ones until one
 * ends. The app refuses more than twice this, which only a broken or hostile
 * worker would send.
 */
export const MAX_OPEN_INFERENCES = 8

/** How often the app says it is still working on a call that sends nothing. */
export const INFER_ALIVE_MS = 60_000

export const hostInferRequestSchema = z.object({
  t: z.literal('infer'),
  id,
  /** The thread whose turn makes the call: the app answers only for its own turns. */
  threadId: id,
  model: z.string().min(1).max(512),
  promptCacheKey: z.string().max(512).optional(),
  providerOptions: z.object({
    reasoning: z.enum(REASONING_LEVELS).optional(),
    maxReasoning: z.enum(REASONING_LEVELS).optional(),
    maxOutputTokens: z.number().int().positive().max(10_000_000).optional(),
  }),
  messages: z.array(inferenceRequestSchema.shape.messages.element).max(20_000),
  tools: z.array(inferenceRequestSchema.shape.tools.element).max(2_000),
  options: z
    .object({
      toolChoice: z.object({ name: z.string().max(256) }).optional(),
      compactAtTokens: z.number().int().positive().optional(),
      suppressReasoning: z.boolean().optional(),
    })
    .optional(),
})

export const hostToAppSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('hello'),
    version: z.string().max(128),
    protocol: z.number().int(),
    pid: z.number().int(),
    // A host from before capabilities can run nothing new; the version check
    // keeps an app from sending it turns in any case.
    capabilities: workerCapabilitiesSchema.optional(),
  }),
  z.object({ t: z.literal('accepted'), id, threadId: id }),
  z.object({
    t: z.literal('refused'),
    id,
    threadId: id,
    reason: z.string().max(2_000),
    code: z.string().max(64).optional(),
  }),
  z.object({ t: z.literal('ended'), id, threadId: id, error: z.string().max(4_000).optional() }),
  z.object({
    t: z.literal('status'),
    id,
    state: z.enum(['running', 'ended', 'refused', 'unknown']),
  }),
  z.object({
    t: z.literal('chunk'),
    threadId: id,
    chunk: objectLike<StreamChunk>(),
    stamp: objectLike<TranscriptStamp>().optional(),
  }),
  z.object({ t: z.literal('snapshot'), snapshot: objectLike<TranscriptSnapshot>() }),
  z.object({
    t: z.literal('approval'),
    id,
    projectId: id,
    threadId: id,
    // Raised by the same gate code as an in-process prompt; the fields the
    // window lays out first are checked, the rest pass as the gate wrote them.
    request: z
      .looseObject({
        title: z.string().max(10_000),
        body: z.string().max(1_000_000),
        type: z.enum(['shell', 'mcp', 'web', 'pii', 'review-spend']),
      })
      .transform((request) => request as ApprovalRequest),
  }),
  z.object({
    t: z.literal('review-diff'),
    id,
    projectId: id,
    threadId: id,
    entry: z
      .object({
        path: z.string().min(1).max(4_096),
        before: z.string(),
        after: z.string(),
        language: z.string().max(128),
        op: z.enum(['write', 'delete', 'rename', 'mkdir']).optional(),
        renameTo: z.string().max(4_096).optional(),
      })
      .transform(({ op, renameTo, ...entry }): QueueEntry => ({
        ...entry,
        ...(op === undefined ? {} : { op }),
        ...(renameTo === undefined ? {} : { renameTo }),
      })),
  }),
  z.object({
    t: z.literal('ssh-prompt'),
    id,
    projectId: id,
    threadId: id,
    request: z
      .object({
        prompt: z.string().max(4_000),
        kind: z.enum(['confirm', 'secret']),
        canRememberOnDevice: z.boolean().optional(),
      })
      .transform(({ canRememberOnDevice, ...request }): SshPromptRequest =>
        canRememberOnDevice === undefined ? request : { ...request, canRememberOnDevice },
      ),
  }),
  z.object({
    t: z.literal('ask-user'),
    id,
    projectId: id,
    threadId: id,
    // Built by the same ask_user tool as an in-process question; the window
    // renders it as it would one of its own.
    request: askUserRequestSchema,
  }),
  z.object({
    t: z.literal('thread-prompt'),
    id,
    projectId: id,
    threadId: id,
    // Built by the same tool code as an in-process prompt; the window checks
    // the destination and the grant again before it submits.
    command: hostThreadPromptCommandSchema,
  }),
  z.object({
    t: z.literal('task-call'),
    id,
    projectId: id,
    threadId: id,
    // Made by the same supervised-command code as an in-process call; the
    // app's supervisor checks the record as it writes it.
    call: hostTaskCallSchema,
  }),
  z.object({ t: z.literal('tasks'), tasks: z.array(supervisedTaskMetaSchema).max(10_000) }),
  z.object({ t: z.literal('task'), task: supervisedTaskMetaSchema }),
  z.object({
    t: z.literal('task-op-answer'),
    id,
    task: supervisedTaskMetaSchema.nullable(),
  }),
  z.object({
    t: z.literal('process-result'),
    id,
    ok: z.boolean(),
    logs: z
      .object({ logs: z.string().max(16_000_000), running: z.boolean() })
      .nullable()
      .optional(),
  }),
  z.object({
    t: z.literal('processes-result'),
    id,
    processes: z
      .array(
        z.object({
          pid: z.number().int().positive(),
          label: z.string().max(100_000),
          type: z.enum(['Background task', 'Command']),
          threadId: id,
          projectId: id,
        }),
      )
      .max(10_000),
  }),
  z.object({ t: z.literal('stopped-all') }),
  z.object({ t: z.literal('agent-released'), id, released: z.boolean() }),
  z.object({ t: z.literal('release-agent'), id, threadId: id, projectId: id.optional() }),
  hostInferRequestSchema,
  z.object({ t: z.literal('infer-cancel'), id }),
  z.object({ t: z.literal('taken'), projectId: id, threadId: id }),
  z.object({ t: z.literal('approval-cancel'), id }),
  z.object({
    t: z.literal('shell-output'),
    chunk: z.string().max(4_000_000),
    taskId: id.nullable(),
  }),
  z.object({
    t: z.literal('instruction-activation'),
    projectKey: z.string().min(1).max(4096),
    threadId: z.string().max(256),
    names: z.array(z.string().max(4096)).max(10_000),
  }),
  z
    .object({
      t: z.literal('test-scenario-result'),
      id,
      status: z
        .object({
          complete: z.boolean(),
          turn: z.number().int(),
          response: z.number().int(),
          waitingFor: z.string().max(256).nullable(),
          cancelledTurns: z.number().int(),
          errors: z.array(z.string().max(4_000)).max(64),
        })
        .optional(),
      error: z.string().max(4_000).optional(),
    })
    .transform(({ status, error, ...rest }): Extract<HostToApp, { t: 'test-scenario-result' }> => ({
      ...rest,
      ...(status === undefined ? {} : { status }),
      ...(error === undefined ? {} : { error }),
    })),
  z.object({ t: z.literal('attached') }),
  z.object({ t: z.literal('guarded-yolo'), threadId: id, phase: guardedYoloPhaseSchema }),
  z.object({
    t: z.literal('store-write'),
    store: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    changes: z
      .array(
        z.union([
          z
            .object({
              key: z.string().min(1).max(256),
              deleted: z.literal(true),
              prior: storePriorSchema.optional(),
            })
            .transform(({ key, prior }): ProfileStoreChange => ({
              key,
              deleted: true,
              ...(prior === undefined ? {} : { prior }),
            })),
          z
            .object({
              key: z.string().min(1).max(256),
              value: z.unknown(),
              prior: storePriorSchema.optional(),
            })
            .transform(({ key, value, prior }): ProfileStoreChange => ({
              key,
              value,
              ...(prior === undefined ? {} : { prior }),
            })),
        ]),
      )
      .max(1_000),
    seq: z.number().int().nonnegative().optional(),
  }),
])

/** The host's socket in this profile. One host serves the whole profile. */
export function turnHostSocketPath(
  userDataPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return localSocketPath(userDataPath, 'turn-host', 'host', platform)
}

export type TurnHostClient = LocalLineClient<HostToApp>
export type TurnHostServer = LocalLineServer<HostToApp>

export function serveTurnHost(
  path: string,
  onMessage: (message: AppToHost, client: TurnHostClient) => void,
  onLeave: (client: TurnHostClient) => void,
): Promise<TurnHostServer> {
  return serveLocalLine<AppToHost, HostToApp>(path, appToHostSchema, onMessage, onLeave)
}

export type TurnHostConnection = LocalLineConnection<AppToHost>

/**
 * Connect to the profile's host. Resolves `null` when nothing is listening;
 * `onClose` runs once when a live connection ends.
 */
export function connectTurnHost(
  path: string,
  onMessage: (message: HostToApp) => void,
  onClose: () => void,
  onFailed?: (failure: LocalLineFailure) => void,
): Promise<TurnHostConnection | null> {
  return connectLocalLine<HostToApp, AppToHost>(path, hostToAppSchema, onMessage, onClose, onFailed)
}
