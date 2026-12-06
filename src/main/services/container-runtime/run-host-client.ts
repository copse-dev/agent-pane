import { spawn } from 'node:child_process'
import { mkdir, open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { SubagentMessage } from '@shared/types'
import type { ThreadContainerRecord } from '@shared/types/container-run.ts'
import { connectLocalLine, type LocalLineConnection } from '../local-socket.ts'
import {
  CONTAINER_RUN_HOST_PROTOCOL,
  RUN_HOST_FOLLOW_UPS_PROTOCOL,
  runHostSocketPath,
  runHostToAppSchema,
  type AppToRunHost,
  type ContainerRunHostRequest,
  type RunHostToApp,
} from './run-host.ts'
import type { RunThreadOptions } from './thread-container.ts'
import type { ApprovalResponse } from '../approval.ts'
import { attributeUserMessages, crossingAnswer } from './run-control.ts'

/**
 * The app's end of a container run whose host side runs in its own process
 * (`run-host.ts`). Starts the process, attaches to it, and settles as the
 * in-process runner would: with the record, or with the run's failure.
 */

export interface RunHostChild {
  /** End the host and everything it started (its process group). */
  kill: () => void
  /** Settles when the process exits. */
  exited: Promise<void>
}

/**
 * The app lost the host without the host reporting how the run ended. A host
 * this session started has been told to end; what its runner would have
 * cleaned up is the caller's to remove.
 */
export class RunHostLostError extends Error {
  override readonly name = 'RunHostLostError'
}

export interface RunHostClientDependencies {
  /** Hand the request over where only the host reads it; returns its path. */
  writeRequest: (request: ContainerRunHostRequest) => Promise<string>
  launch: (requestFile: string, runtimeId: string) => Promise<RunHostChild>
  socketPath: (runtimeId: string) => string
  connect?: typeof connectLocalLine<RunHostToApp, AppToRunHost>
  /** How long a started host has to start listening. */
  connectTimeoutMs?: number
  /** This app's version, said in its hello. */
  version?: string
}

/** Rejection of a run the app let go of at quit; its host carries on. */
export class RunHostDetached extends Error {
  constructor() {
    super('The run continues outside the app')
    this.name = 'RunHostDetached'
  }
}

export interface FollowHostOptions extends RunThreadOptions {
  /** Let go of the run without stopping it, as the app does when it quits. */
  detach?: AbortSignal
}

export async function runThroughHost(
  request: ContainerRunHostRequest,
  options: FollowHostOptions,
  deps: RunHostClientDependencies,
): Promise<ThreadContainerRecord> {
  const child = await deps.launch(await deps.writeRequest(request), request.runtimeId)
  const host = { exited: false }
  void child.exited.then(() => {
    host.exited = true
  })
  try {
    return await followHost(deps.socketPath(request.runtimeId), options, {
      ...(deps.connect ? { connect: deps.connect } : {}),
      // A host that has just started may not be listening yet.
      waitMs: deps.connectTimeoutMs ?? 30_000,
      ...(deps.version === undefined ? {} : { version: deps.version }),
      gone: () => host.exited,
    })
  } catch (error) {
    if (error instanceof RunHostLostError) child.kill()
    throw error
  }
}

/**
 * Attach to a host that is serving a run, and settle as the in-process runner
 * would: with the record, or with the run's failure. A relaunched app follows
 * a run the last session left running the same way (`waitMs` 0: it is up, or
 * it is gone).
 */
export async function followHost(
  path: string,
  options: FollowHostOptions,
  deps: {
    connect?: typeof connectLocalLine<RunHostToApp, AppToRunHost>
    waitMs?: number
    /** Whether the host is known to have exited, so waiting is pointless. */
    gone?: () => boolean
    /** This app's version, said in its hello. */
    version?: string
  } = {},
): Promise<ThreadContainerRecord> {
  const connect = deps.connect ?? connectLocalLine<RunHostToApp, AppToRunHost>
  let settle: { resolve: (record: ThreadContainerRecord) => void; reject: (error: Error) => void }
  const result = new Promise<ThreadContainerRecord>((resolve, reject) => {
    settle = { resolve, reject }
  })
  let settled = false
  let connection: LocalLineConnection<AppToRunHost> | null = null
  // The host's questions this window is answering, by the host's id (R5).
  const asked = new Map<number, AbortController>()
  let stopAttending = (): void => undefined
  // Follow-ups this window sent the run, by id, waiting for the guest's word (R5).
  const followUps = new Map<number, (taken: boolean) => void>()
  let nextFollowUp = 1
  // What the host's hello said it speaks: 0 for a host from before hello.
  let hostProtocol = 0
  // An older host relays the guest's roles unchecked, so nothing it relays
  // shows as the user's words.
  const shown = (messages: SubagentMessage[]): SubagentMessage[] =>
    hostProtocol >= RUN_HOST_FOLLOW_UPS_PROTOCOL ? messages : attributeUserMessages(messages, [])
  const sendFollowUp = (text: string): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (settled || connection === null) {
        resolve(false)
        return
      }
      const id = nextFollowUp
      nextFollowUp += 1
      followUps.set(id, resolve)
      connection.send({ t: 'follow-up', id, text })
    })
  const finish = (outcome: ThreadContainerRecord | Error): void => {
    if (settled) return
    settled = true
    stopAttending()
    for (const settle of followUps.values()) settle(false)
    followUps.clear()
    options.onFollowUps?.(null)
    for (const controller of asked.values()) controller.abort()
    asked.clear()
    connection?.close()
    if (outcome instanceof Error) settle.reject(outcome)
    else settle.resolve(outcome)
  }
  const onMessage = (message: RunHostToApp): void => {
    switch (message.t) {
      case 'hello':
        // Whatever answers on a run's socket must be a run host. Not a lost
        // host: the run's container is not this answer's to clean up.
        if (!message.capabilities.roles.includes('container-run'))
          finish(new Error('Something other than a run host answered on its socket'))
        else {
          hostProtocol = message.protocol
          // Only a host that says it takes follow-ups is sent one; it answers each.
          if (hostProtocol >= RUN_HOST_FOLLOW_UPS_PROTOCOL) options.onFollowUps?.(sendFollowUp)
        }
        return
      case 'state':
        for (const line of message.log) options.onLog?.(line)
        if (message.phase !== null) options.onPhase?.(message.phase)
        if (message.transcript && message.transcript.length > 0) {
          options.onTranscript?.(shown(message.transcript))
        }
        return
      case 'transcript':
        options.onTranscript?.(shown(message.messages))
        return
      case 'log':
        options.onLog?.(message.line)
        return
      case 'phase':
        options.onPhase?.(message.phase)
        return
      case 'attendance':
        return
      case 'approval': {
        const attendance = options.attendance
        if (!attendance || asked.has(message.id)) return
        const controller = new AbortController()
        asked.set(message.id, controller)
        const answer = (response: ApprovalResponse): void => {
          if (asked.get(message.id) !== controller) return
          asked.delete(message.id)
          connection?.send({
            t: 'approval-answer',
            id: message.id,
            response: crossingAnswer(response),
          })
        }
        attendance.ask(message.request, controller.signal).then(answer, () => {
          answer({ approved: false, remember: false, resolution: 'unavailable' })
        })
        return
      }
      case 'follow-up-taken': {
        const settle = followUps.get(message.id)
        followUps.delete(message.id)
        settle?.(message.taken)
        return
      }
      case 'approval-cancel':
        asked.get(message.id)?.abort()
        asked.delete(message.id)
        return
      case 'done':
        finish({ ...message.record, transcript: shown(message.record.transcript) })
        return
      case 'failed':
        finish(new Error(message.error))
    }
  }
  const onClose = (): void => {
    finish(new RunHostLostError('The run host stopped before the run finished'))
  }

  const deadline = Date.now() + (deps.waitMs ?? 0)
  let live: LocalLineConnection<AppToRunHost> | null
  for (;;) {
    live = await connect(path, runHostToAppSchema, onMessage, onClose)
    if (live !== null) break
    if (deps.gone?.() === true) throw new RunHostLostError('The run host exited before it started')
    if (Date.now() >= deadline) {
      throw new RunHostLostError(
        deps.waitMs ? 'The run host did not start in time' : 'The run host is not running',
      )
    }
    if (options.signal?.aborted === true) {
      throw new RunHostLostError('Stopped by you before the run host started')
    }
    await delay(100)
  }
  connection = live
  live.send({
    t: 'hello',
    version: deps.version ?? 'unknown',
    protocol: CONTAINER_RUN_HOST_PROTOCOL,
  })
  live.send({ t: 'attach' })
  // Answer the run's questions from here while the window says so (R5).
  const attendance = options.attendance
  if (attendance) {
    if (attendance.attended()) live.send({ t: 'attend', on: true })
    stopAttending = attendance.subscribe((on) => {
      live.send({ t: 'attend', on })
    })
  }
  const askStop = (): void => {
    live.send({ t: 'stop' })
  }
  const letGo = (): void => {
    finish(new RunHostDetached())
  }
  if (options.signal?.aborted === true) askStop()
  else options.signal?.addEventListener('abort', askStop, { once: true })
  if (options.detach?.aborted === true) letGo()
  else options.detach?.addEventListener('abort', letGo, { once: true })
  try {
    return await result
  } finally {
    options.signal?.removeEventListener('abort', askStop)
    options.detach?.removeEventListener('abort', letGo)
  }
}

/** `container-run-host.js` beside the main bundle that imports this module. */
export function runHostEntryPath(): string {
  return join(__dirname, 'container-run-host.js')
}

export interface RunHostLaunchOptions {
  /** The app's executable; run as Node through `ELECTRON_RUN_AS_NODE`. */
  execPath: string
  entryPath: string
  userDataPath: string
  appVersion: string
  packaged: boolean
  env: NodeJS.ProcessEnv
}

/** Production wiring: a detached host per run, logging into the profile. */
export function runHostClientDependencies(launch: RunHostLaunchOptions): RunHostClientDependencies {
  const hostDir = join(launch.userDataPath, 'container-hosts')
  return {
    writeRequest: async (request): Promise<string> => {
      await mkdir(hostDir, { recursive: true, mode: 0o700 })
      const file = join(hostDir, `${request.runtimeId}.request.json`)
      await writeFile(file, JSON.stringify(request), { mode: 0o600 })
      return file
    },
    launch: async (requestFile, runtimeId): Promise<RunHostChild> => {
      const logs = join(launch.userDataPath, 'logs')
      await mkdir(logs, { recursive: true })
      const log = await open(join(logs, `container-run-${runtimeId}.log`), 'a', 0o600)
      try {
        const child = spawn(
          launch.execPath,
          [
            launch.entryPath,
            '--user-data',
            launch.userDataPath,
            '--request',
            requestFile,
            '--app-version',
            launch.appVersion,
            ...(launch.packaged ? ['--packaged'] : []),
          ],
          {
            env: { ...launch.env, ELECTRON_RUN_AS_NODE: '1' },
            stdio: ['ignore', log.fd, log.fd],
            // Its own process group, so the app's exit does not take the run with it.
            detached: true,
          },
        )
        const exited = new Promise<void>((resolve) => {
          child.once('exit', () => {
            resolve()
          })
          child.once('error', () => {
            resolve()
          })
        })
        child.unref()
        const kill = (): void => {
          try {
            if (process.platform !== 'win32' && child.pid !== undefined) {
              process.kill(-child.pid, 'SIGTERM')
            } else child.kill()
          } catch {
            // Already gone.
          }
        }
        return { kill, exited }
      } finally {
        await log.close()
      }
    },
    socketPath: (runtimeId): string => runHostSocketPath(launch.userDataPath, runtimeId),
    version: launch.appVersion,
  }
}
