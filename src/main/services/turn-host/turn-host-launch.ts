import { spawn, type SpawnOptions } from 'node:child_process'
import { mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { setTimeout as delay } from 'node:timers/promises'
import {
  canRequestApproval,
  requestApproval,
  runWithApprovalOwner,
  type ApprovalRequest,
  type ApprovalResponse,
} from '../approval.ts'
import { runWithDecisionRecorder } from '../security/decision-log-store.ts'
import { canAskUser, requestUserAnswers, type AskUserResult } from '../ask-user.ts'
import { reviewRemoteStagedDiff } from '../diff-queue.ts'
import { requestSshPrompt } from '../ssh-workspace/ssh-prompt.ts'
import { deleteSetting, getDecodedSetting, setSetting } from '../storage/settings.ts'
import { storageDelete, storageGet, storageSet } from '../storage/storage.ts'
import type { ProfileStoreChange } from '../turn-worker/read-only-profile-store.ts'
import { redactSecrets } from '@copse/llm/redact-secrets.ts'
import { knownSecrets } from '../classifiers/classifier-service.ts'
import { isPidAlive } from '../exec/subprocess-kill.ts'
import { releaseIdleAcpSession } from '../acp/acp-session-pool.ts'
import { appInference } from './app-inference.ts'
import { READ_OUTSIDE_THREAD_FOOTER } from '../security/read-outside-project.ts'
import {
  grantThreadAccess,
  threadAccessFromCause,
  threadAccessRequest,
  threadAccessRevision,
  type ThreadAccess,
} from '../security/thread-access.ts'
import {
  namesOwners,
  refusesHostChange,
  refusesOwnerThreads,
  spendHostStartedRuns,
} from './host-store-write-policy.ts'
import { admitted, type HostAdmission } from './host-admission.ts'
import {
  saveGrant,
  savedGrantOf,
  savedGrantOffer,
  type SavedGrantOffer,
} from './host-saved-grants.ts'
import { readHostDispatchRecord } from './host-dispatch-record.ts'
import { TurnHostLink, type TurnHostLinkDependencies } from './turn-host-link.ts'
import {
  connectTurnHost,
  turnHostSocketPath,
  type HostApprovalAnswer,
} from './turn-host-protocol.ts'
import {
  getProjectThread,
  threadDirectoryPath,
  loadProjectThreadMetas,
  updateMeta,
} from '../thread-store.ts'

/**
 * Start the profile's turn host if none answers, and open the app's line to it
 * (`docs/plans/local-turn-worker.md`, "Every turn in a turn host", H2).
 *
 * The host is the app's own binary run as Node, detached in its own process
 * group so the app's exit does not take it along, logging to
 * `<profile>/logs/turn-host.log`. The app never waits on it: turns run in main
 * until the link reports ready.
 */

/** Whether turns run in the profile's turn host rather than in the app's main process. */
export const TURNS_RUN_IN_HOST_SETTING = 'turnsRunInHost'
/**
 * Off by default until host turns can use the browser tools, canvas and
 * native steering (`docs/plans/local-turn-worker.md`, H6). Only a profile that
 * saved the switch has the setting at all (Settings saves the fields a user
 * changed), so one that never touched it gets this default and one that did
 * keeps its choice.
 */
export const TURNS_RUN_IN_HOST_DEFAULT = false

/** Whether this app sends its turns to the turn host. */
export function turnsRunInHost(read: (key: string, fallback: boolean) => unknown): boolean {
  return read(TURNS_RUN_IN_HOST_SETTING, TURNS_RUN_IN_HOST_DEFAULT) === true
}

/**
 * Whether an SSH project's turns go to a worker on its host
 * (`harness-worker-roadmap.md`, R3): a switch of its own, off unless turned
 * on, so the default for this computer's host never installs a worker on
 * every SSH host, where background commands do not run yet.
 */
export const SSH_TURNS_RUN_ON_HOST_SETTING = 'sshTurnsRunOnHost'

/**
 * Give SSH workers their own switch once, at launch, and say whether it is
 * on, without waiting for the write. Before, one switch, saved on, also sent
 * SSH projects' turns to their hosts: a profile that saved it on keeps that,
 * any other starts with it off. A profile without the setting gets it saved
 * either way: left unsaved, a later save of the local switch would read as
 * that old meaning at the next launch.
 */
export function settleSshTurnsSetting(
  read: (key: string, fallback: null) => unknown,
  write: (key: string, value: boolean) => Promise<void>,
  onError: (error: unknown) => void,
): boolean {
  const saved = read(SSH_TURNS_RUN_ON_HOST_SETTING, null)
  if (typeof saved === 'boolean') return saved
  const on = read(TURNS_RUN_IN_HOST_SETTING, null) === true
  write(SSH_TURNS_RUN_ON_HOST_SETTING, on).catch(onError)
  return on
}

type Spawn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => { unref(): void; pid?: number | undefined }

export interface TurnHostLaunchDependencies {
  /** The app's executable; run as Node through `ELECTRON_RUN_AS_NODE`. */
  execPath: string
  /** `dist/main/turn-host.js`, next to the main bundle. */
  hostPath: string
  userDataPath: string
  appVersion: string
  packaged: boolean
  env: NodeJS.ProcessEnv
  spawn?: Spawn
  log: (line: string) => void
  onThreadTaken: (projectId: string, threadId: string) => void
  /** Paint a host turn's live command output into the window's terminal pane. */
  onShellOutput?: (chunk: string, taskId: string | null) => void
  /** The host's background tasks, for the Background tasks control (`host-task-mirror.ts`). */
  onHostTasks?: TurnHostLinkDependencies['onHostTasks']
  onHostTask?: TurnHostLinkDependencies['onHostTask']
  onHostTasksLost?: TurnHostLinkDependencies['onHostTasksLost']
  onInstructionActivation?: (projectKey: string, threadId: string, names: string[]) => void
  sendThreadPrompt?: TurnHostLinkDependencies['sendThreadPrompt']
  callTaskSupervisor?: TurnHostLinkDependencies['callTaskSupervisor']
  onUnfollowedChunk?: TurnHostLinkDependencies['onUnfollowedChunk']
  /** How long to keep trying to reach a host that is still booting. */
  connectWithinMs?: number
}

/** `turn-host.js` beside the main bundle that imports this module. */
export function turnHostPath(): string {
  return join(__dirname, 'turn-host.js')
}

export function turnHostLogPath(userDataPath: string): string {
  return join(userDataPath, 'logs', 'turn-host.log')
}

/** Start the profile's host, detached; it outlives the app. */
export function startTurnHost(deps: TurnHostLaunchDependencies): void {
  mkdirSync(join(deps.userDataPath, 'logs'), { recursive: true })
  const log = openSync(turnHostLogPath(deps.userDataPath), 'a', 0o600)
  const child = (deps.spawn ?? spawn)(
    deps.execPath,
    [
      deps.hostPath,
      '--user-data',
      deps.userDataPath,
      '--app-version',
      deps.appVersion,
      ...(deps.packaged ? ['--packaged'] : []),
    ],
    {
      env: { ...deps.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', log, log],
      // Its own process group: the app's exit, or a signal to its group, must
      // not take the host and its turns with it.
      detached: true,
    },
  )
  child.unref()
  deps.log(`[turn-host] started pid ${String(child.pid ?? 'unknown')}`)
}

/** Settle a thread left running interrupted, so Continue is the user's call. */
export async function settleInterrupted(projectId: string, threadId: string): Promise<void> {
  const meta = (await loadProjectThreadMetas(projectId)).find((m) => m.id === threadId)
  if (meta?.status !== 'running') return
  await updateMeta(projectId, threadId, { status: 'idle', interruptedTurnAt: Date.now() })
}

/** The link to the profile's host, wired to its stores. */
export function createTurnHostLink(
  deps: TurnHostLaunchDependencies,
  /**
   * A host elsewhere (an SSH host's worker) replaces how it is reached; a
   * client-only app's link never places a turn in the app.
   */
  elsewhere: Partial<
    Pick<
      TurnHostLinkDependencies,
      | 'connect'
      | 'readRecord'
      | 'isAlive'
      | 'onThreadTaken'
      | 'applyStoreWrite'
      | 'sendThreadPrompt'
      | 'callTaskSupervisor'
      | 'onHostTasks'
      | 'onHostTask'
      | 'onHostTasksLost'
      | 'askSsh'
      | 'clientOnly'
      | 'guardedYolo'
    >
  > & {
    /**
     * What the host may act for. Left out, anything; an SSH host only for a
     * turn this app sent it.
     */
    admits?: HostAdmission
  } = {},
): TurnHostLink {
  const socketPath = turnHostSocketPath(deps.userDataPath)
  const { admits, ...replaced } = elsewhere
  const linkDeps: TurnHostLinkDependencies = {
    version: deps.appVersion,
    connect: (onMessage, onClose, onFailed) =>
      connectTurnHost(socketPath, onMessage, onClose, onFailed),
    readRecord: (projectId, threadId) =>
      readHostDispatchRecord(threadDirectoryPath(projectId, threadId)),
    isAlive: isPidAlive,
    settleUncertain: settleInterrupted,
    // Filed under the host turn's thread, so it shows on that thread and on
    // the user's other devices as an in-process turn's prompt does.
    askUser: async ({ projectId, threadId, request }, signal): Promise<HostApprovalAnswer> =>
      canRequestApproval()
        ? askHostTurnApproval({ projectId, threadId }, request, signal)
        : hostApprovalAnswerHere(null),
    // The window's question dialog, filed under the host turn's thread.
    // With no window to ask, or one that closed before an answer, the host
    // keeps the question for the next window rather than taking blanks.
    askQuestions: async (
      { projectId, threadId, request },
      signal,
    ): Promise<AskUserResult | null> => {
      if (!canAskUser()) return null
      const result = await requestUserAnswers({ ...request, projectId, threadId }, signal)
      return result.windowClosed ? null : result
    },
    // The thread's diff panel shows it; deciding there answers the host.
    reviewDiff: ({ projectId, threadId, entry }, signal) =>
      reviewRemoteStagedDiff({ projectId, threadId }, entry, signal),
    // The window's own SSH dialog. It has no cancel, so a host that stops
    // waiting leaves it to be dismissed; the answer is then dropped.
    askSsh: ({ request }) => requestSshPrompt(request),
    applyStoreWrite: ({ store, changes, seq }): Promise<void> =>
      applyHostStoreWrite(store, changes, deps.log, { kept: seq !== undefined }),
    onThreadTaken: deps.onThreadTaken,
    // Only a worker without keys asks; the profile's own host has them.
    infer: appInference,
    redact: (text) => redactSecrets(text, knownSecrets()),
    ...(deps.onShellOutput ? { onShellOutput: deps.onShellOutput } : {}),
    ...(deps.onHostTasks ? { onHostTasks: deps.onHostTasks } : {}),
    ...(deps.onHostTask ? { onHostTask: deps.onHostTask } : {}),
    ...(deps.onHostTasksLost ? { onHostTasksLost: deps.onHostTasksLost } : {}),
    ...(deps.onInstructionActivation
      ? { onInstructionActivation: deps.onInstructionActivation }
      : {}),
    ...(deps.sendThreadPrompt ? { sendThreadPrompt: deps.sendThreadPrompt } : {}),
    ...(deps.callTaskSupervisor ? { callTaskSupervisor: deps.callTaskSupervisor } : {}),
    ...(deps.onUnfollowedChunk ? { onUnfollowedChunk: deps.onUnfollowedChunk } : {}),
    log: deps.log,
    // The host runs the thread's agent next: this app's own copy goes first.
    releaseLocalAgent: releaseIdleAcpSession,
    ...replaced,
  }
  return new TurnHostLink(admits === undefined ? linkDeps : admitted(linkDeps, admits))
}

/**
 * Reach the profile's host, starting one if nothing answers, and keep trying
 * while it boots. Resolves whether a host of this app's version is on the line.
 * A host of another version is left to retire: it was told this app's version
 * in `hello`, finishes its turns and exits, and the next launch starts one.
 */
export async function connectOrStartTurnHost(
  link: TurnHostLink,
  deps: TurnHostLaunchDependencies,
): Promise<boolean> {
  if (await link.ensureConnected()) return true
  startTurnHost(deps)
  const deadline = Date.now() + (deps.connectWithinMs ?? 60_000)
  while (Date.now() < deadline) {
    await delay(250)
    if (await link.ensureConnected()) return true
  }
  deps.log('[turn-host] the host did not answer; turns run in the app')
  return false
}

/**
 * The host's answer from this app: null when no window could ask. Nobody here
 * answered then, nor when the prompt settled with no one to answer it (as a
 * quit tears the dialog down, a repeat of the prompt can settle that way): the
 * approval stays with the host, for a phone or the next app, rather than being
 * denied for want of a dialog.
 */
export function hostApprovalAnswerHere(response: ApprovalResponse | null): HostApprovalAnswer {
  if (response === null || response.resolution === 'unavailable')
    return { approved: false, remember: false, resolution: 'window-closed' }
  return hostApprovalAnswer(response)
}

/**
 * A host turn's approval as the window asks it. Whatever a host saves for a
 * remembered answer reaches the profile as a host write, which the app
 * refuses, so the host's own offer to remember is not shown (as remembering
 * an SSH secret is not), and neither is keeping a folder readable for the
 * project. A grant the prompt names is offered in this app's words instead
 * and saved here (`host-saved-grants.ts`). A grant the host keeps in its own
 * memory stays: a read outside the project, approved for the chat, and a
 * command's turn-tree lease.
 */
function asHostTurnAsks(request: ApprovalRequest, offer: SavedGrantOffer | null): ApprovalRequest {
  const {
    allowRemember: _allowRemember,
    rememberLabel: _rememberLabel,
    rememberDefault: _rememberDefault,
    rememberSubject: _rememberSubject,
    savedGrant: _savedGrant,
    approveOnceLabel,
    ...once
  } = request
  // "Allow for this project" beside "Allow once", or a remember checkbox.
  if (offer !== null) return { ...once, ...offer }
  if (!keepsChatGrant(request)) return once
  // "Allow reads for this chat" or "Approve this command".
  const asked: ApprovalRequest =
    approveOnceLabel === undefined ? once : { ...once, approveOnceLabel }
  if (!request.turnTreeLeaseSubject?.startsWith(PROJECT_READ_LEASE)) return asked
  const {
    allowTurnTreeLease: _allowLease,
    turnTreeLeaseLabel: _leaseLabel,
    turnTreeLeaseDefault: _leaseDefault,
    turnTreeLeaseSubject: _leaseSubject,
    ...forChat
  } = asked
  return { ...forChat, bodyFooter: READ_OUTSIDE_THREAD_FOOTER }
}

/** The project-read offer's lease subject (`permission-gate.ts`). */
const PROJECT_READ_LEASE = 'project-read:'

/** A read outside the project: its chat grant lives in the host's memory. */
function keepsChatGrant(request: ApprovalRequest): boolean {
  return request.cause === 'shell-read-outside-project'
}

/**
 * Ask the window a host turn's approval, as the host gets it back. Access to
 * other threads is granted here, where the user answered: the host's own
 * write of the grant is refused like any other. The dialog then shows this
 * app's wording for that access, not the host's, so the grant saved is the
 * one the user read.
 */
export async function askHostTurnApproval(
  owner: { projectId: string; threadId: string },
  request: ApprovalRequest,
  signal: AbortSignal,
): Promise<HostApprovalAnswer> {
  const access = threadAccessFromCause(request.cause)
  if (access !== null) return askHostThreadAccess(owner, access, request, signal)
  const grant = savedGrantOf(request)
  const offer = grant === null ? null : savedGrantOffer(grant)
  const answer = await askForHost(owner, asHostTurnAsks(request, offer), signal)
  // The host keeps a remembered grant in its memory once the app saved it,
  // so it also asks no more in the rest of this turn.
  const remembered =
    keepsChatGrant(request) ||
    (grant !== null &&
      offer !== null &&
      answer.approved &&
      answer.remember &&
      (answer.resolution ?? 'user') === 'user' &&
      !signal.aborted &&
      (await saveGrant(grant).then(
        () => true,
        (error: unknown) => {
          console.warn('[turn-host] could not save a remembered grant:', error)
          return false
        },
      )))
  return hostApprovalAnswerHere({ ...answer, remember: remembered && answer.remember })
}

/**
 * A host turn asks for another thread's access. The dialog is the app's own,
 * built as {@link ensureThreadAccess} builds it, with nothing of the host's
 * text, and the grant is saved here only for the user's own Allow.
 */
async function askHostThreadAccess(
  owner: { projectId: string; threadId: string },
  access: ThreadAccess,
  request: ApprovalRequest,
  signal: AbortSignal,
): Promise<HostApprovalAnswer> {
  const revision = threadAccessRevision(owner.threadId, access)
  const asked: ApprovalRequest = {
    ...threadAccessRequest(access),
    ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
  }
  const answer = await askForHost(owner, asked, signal)
  const allowed =
    answer.approved &&
    (answer.resolution ?? 'user') === 'user' &&
    !signal.aborted &&
    (await grantThreadAccess(owner.threadId, access, revision))
  return hostApprovalAnswerHere({ ...answer, approved: allowed, remember: false })
}

/** What of the window's answer goes back to the host, which logs it. */
export function hostApprovalAnswer(response: ApprovalResponse): HostApprovalAnswer {
  return {
    approved: response.approved,
    remember: response.remember,
    grantScope: response.grantScope,
    resolution: response.resolution,
    device: response.device,
  }
}

/**
 * Ask the window a host turn's approval, filed under its thread. The host
 * logs the decision in the thread itself, from how it settled and who
 * answered: a second line from here would repeat it, and on an SSH host would
 * make the two copies go apart.
 */
export function askForHost(
  owner: { projectId: string; threadId: string },
  request: ApprovalRequest,
  signal: AbortSignal,
): Promise<ApprovalResponse> {
  return runWithDecisionRecorder(
    () => undefined,
    () => runWithApprovalOwner(owner, () => requestApproval(request, signal)),
  )
}

/** What `key` holds in the app's copy of `store`; undefined when absent. */
function currentValue(store: string, key: string): unknown {
  return store === 'config'
    ? storageGet(key)
    : store === 'settings'
      ? getDecodedSetting(key, z.unknown())
      : undefined
}

/** A thread the app has, by its message count. */
async function threadInStore(
  projectId: string,
  threadId: string,
): Promise<{ messages: number } | null> {
  const thread = await getProjectThread(projectId, threadId)
  return thread === null ? null : { messages: thread.messages.length }
}

/** Whether the key holds what it held when the host made `change`. */
function stillHolds(store: string, change: ProfileStoreChange): boolean {
  const prior = change.prior ?? {}
  const now = currentValue(store, change.key)
  // Absent reads undefined in both stores; a stored null is a value, as the
  // host records it (`{ value: null }`).
  if (!('value' in prior)) return now === undefined
  return isDeepStrictEqual(now, prior.value)
}

/**
 * Save a host turn's change to a shared store as the app's own write would be
 * (decision 5). Settings go through their schemas. Only what
 * `host-store-write-policy.ts` allows is saved: a key, a grant or anything else
 * the user changes only here is refused, as is any store the app does not keep
 * for a host.
 */
export async function applyHostStoreWrite(
  store: string,
  changes: readonly ProfileStoreChange[],
  log: (line: string) => void,
  options: {
    /**
     * Kept by the host while no app was attached: saved only where the key
     * still holds what the host saw, so a later change made here stands.
     */
    kept?: boolean
  } = {},
): Promise<void> {
  const saving: Promise<void>[] = []
  for (const change of changes) {
    const current = currentValue(store, change.key)
    if (
      refusesHostChange(store, change, current) ||
      // Only the owners wait on the thread store: other writes stay in order.
      (namesOwners(store, change.key) &&
        (await refusesOwnerThreads(store, change, current, threadInStore)))
    ) {
      log(`[turn-host] refused a host write to ${store}.json "${change.key}"`)
      continue
    }
    if (options.kept === true && change.prior !== undefined && !stillHolds(store, change)) {
      log(`[turn-host] kept no older host write to ${store}.json "${change.key}": it changed since`)
      continue
    }
    const deleted = 'deleted' in change
    if (store === 'config') {
      try {
        if (deleted) storageDelete(change.key)
        else storageSet(change.key, spendHostStartedRuns(store, change.key, current, change.value))
      } catch (error) {
        saving.push(Promise.reject(error instanceof Error ? error : new Error(String(error))))
      }
    } else if (store === 'settings') {
      const saved = (
        deleted ? deleteSetting(change.key) : setSetting(change.key, change.value)
      ).then(
        () => undefined,
        (error: unknown) => {
          log(`[turn-host] could not save setting "${change.key}": ${String(error)}`)
          throw error
        },
      )
      // A setting is saved through a queue, and reads as saved only once it
      // is: a later kept change checks the key against this one's value, so
      // it waits for this one first.
      if (options.kept === true)
        await saved.catch((error: unknown) => {
          saving.push(Promise.reject(error instanceof Error ? error : new Error(String(error))))
        })
      else saving.push(saved)
    } else {
      log(`[turn-host] kept no host write to ${store}.json "${change.key}"`)
    }
  }
  // Settled once every change is on disk; rejects when one is not.
  await Promise.all(saving)
}
