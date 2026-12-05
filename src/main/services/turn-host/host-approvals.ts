import { randomUUID } from 'node:crypto'
import type { ApprovalRequest, ApprovalResponse } from '../approval.ts'
import type { AskUserRequest, AskUserResult } from '../ask-user.ts'
import type { HumanDecisionPrincipal, HumanDecisions } from '../human-decisions.ts'
import type { AskUserQuestion } from '@copse/agent/ask-user-format.ts'
import type { QueueEntry } from '../diff-queue.ts'
import type { SshPromptRequest, SshPromptResponse } from '../ssh-workspace/ssh-prompt.ts'
import type { ThreadPromptResult } from '@shared/thread-prompt.ts'
import type { HostTaskCall, HostTaskCallResult } from './host-task-supervisor.ts'
import type {
  HostApprovalAnswer,
  HostThreadPromptCommand,
  HostToApp,
} from './turn-host-protocol.ts'

/**
 * The prompts host turns are waiting on (`docs/plans/local-turn-worker.md`,
 * "Every turn in a turn host", H3 and H3b): approvals, staged edits for the diff
 * panel, SSH password and host-key prompts, and prompts to other threads (the
 * window submits those, as it does for an in-process turn). Background commands
 * use the same line for their task records, which are the app's.
 *
 * A host turn asks here instead of a window. Each prompt goes to every attached
 * app, waits for an answer however long none is attached, and is asked again of
 * each app that attaches, so a prompt raised while the window was closed is
 * there when it opens. The first answer settles it, and every app is told to
 * take it down.
 */

type PromptMessage = Extract<
  HostToApp,
  { t: 'approval' | 'review-diff' | 'ssh-prompt' | 'thread-prompt' | 'task-call' | 'ask-user' }
>

const DENIED: ApprovalResponse = { approved: false, remember: false }
const CANCELLED: ThreadPromptResult = { ok: false, error: 'Sending was cancelled.' }

interface OpenPrompt<T> {
  message: PromptMessage
  resolve: (answer: T) => void
}

/**
 * Where a paired phone sees and answers the host's approvals and questions
 * while no app is open (`docs/plans/harness-worker-roadmap.md`, R7 steps 2
 * and 3). The phone's Mobile Companion, which the host serves then, reads the
 * same registry the app's does.
 */
export interface HostPhoneDecisions {
  decisions: Pick<HumanDecisions, 'register'>
  /** Count a waiting question for the phone's activity list; returns its removal. */
  trackQuestions: (id: string, threadId: string, questions: AskUserQuestion[]) => () => void
  /** Log that the phone answered a thread's questions, as the app's prompt does. */
  questionsAnswered: (projectId: string, threadId: string, device: HumanDecisionPrincipal) => void
}

export class HostApprovals {
  /** Waiting prompts by kind, so each settles only with an answer of its own type. */
  private readonly approvals = new Map<string, OpenPrompt<ApprovalResponse>>()
  private readonly diffs = new Map<string, OpenPrompt<boolean>>()
  private readonly ssh = new Map<string, OpenPrompt<SshPromptResponse>>()
  private readonly threadPrompts = new Map<string, OpenPrompt<ThreadPromptResult>>()
  private readonly taskCalls = new Map<string, OpenPrompt<HostTaskCallResult>>()
  private readonly questions = new Map<string, OpenPrompt<AskUserResult>>()
  /** Every waiting prompt in the order it was raised, for an app that attaches. */
  private readonly raised = new Map<string, PromptMessage>()
  private readonly send: (message: HostToApp) => void
  private readonly createId: () => string
  private readonly phone: HostPhoneDecisions | undefined
  /** What to undo once a prompt settles: its phone registration. */
  private readonly cleanups = new Map<string, () => void>()

  constructor(
    send: (message: HostToApp) => void,
    createId: () => string = randomUUID,
    phone?: HostPhoneDecisions,
  ) {
    this.send = send
    this.createId = createId
    this.phone = phone
  }

  /** Ask the window on behalf of a thread's turn. A Stop (the signal) denies. */
  ask(
    projectId: string,
    threadId: string,
    request: ApprovalRequest,
    signal?: AbortSignal,
  ): Promise<ApprovalResponse> {
    const id = this.createId()
    const phone = this.phone
    if (phone !== undefined && signal?.aborted !== true) {
      // The phone answers once, for this call only, as it does in the app.
      const remove = phone.decisions.register(
        projectId,
        threadId,
        {
          id,
          kind: 'approval',
          title: request.title,
          body: request.body,
          ...(request.bodyAdvice !== undefined ? { advice: request.bodyAdvice } : {}),
          ...(request.bodyFooter !== undefined ? { footer: request.bodyFooter } : {}),
        },
        (answer, device) => {
          if (answer.kind !== 'approval') return
          this.answer(id, {
            approved: answer.approved,
            remember: false,
            grantScope: 'once',
            resolution: 'user',
            device,
          })
        },
      )
      this.cleanups.set(id, remove)
    }
    return this.prompt(
      this.approvals,
      { t: 'approval', id, projectId, threadId, request },
      DENIED,
      signal,
    )
  }

  /**
   * Show a staged edit in the window's diff panel. Resolves whether the user
   * approved it; the host applies it, so it is written once, where the turn runs.
   */
  reviewDiff(
    projectId: string,
    threadId: string,
    entry: QueueEntry,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.prompt(
      this.diffs,
      { t: 'review-diff', id: this.createId(), projectId, threadId, entry },
      false,
      signal,
    )
  }

  /** Ask for an SSH password or host-key answer. Empty means no answer. */
  askSsh(
    projectId: string,
    threadId: string,
    request: SshPromptRequest,
  ): Promise<SshPromptResponse> {
    return this.prompt(
      this.ssh,
      { t: 'ssh-prompt', id: this.createId(), projectId, threadId, request },
      { value: '' },
    )
  }

  /** Have the window submit a prompt to another thread. A Stop cancels it. */
  sendThreadPrompt(
    projectId: string,
    threadId: string,
    command: HostThreadPromptCommand,
    signal?: AbortSignal,
  ): Promise<ThreadPromptResult> {
    return this.prompt(
      this.threadPrompts,
      { t: 'thread-prompt', id: this.createId(), projectId, threadId, command },
      CANCELLED,
      signal,
    )
  }

  /**
   * Have the app's task supervisor record a background command's task. Waits
   * for an app however long none is attached, as the record is the app's.
   */
  callTaskSupervisor(
    projectId: string,
    threadId: string,
    call: HostTaskCall,
  ): Promise<HostTaskCallResult> {
    return this.prompt(
      this.taskCalls,
      { t: 'task-call', id: this.createId(), projectId, threadId, call },
      { error: 'unanswered' },
    )
  }

  /** Put the agent's own questions (`ask_user`) to the window. A Stop withdraws them. */
  askQuestions(
    projectId: string,
    threadId: string,
    request: AskUserRequest,
    signal?: AbortSignal,
  ): Promise<AskUserResult> {
    const id = this.createId()
    const phone = this.phone
    if (phone !== undefined && signal?.aborted !== true) {
      const untrack = phone.trackQuestions(id, threadId, request.questions)
      const remove = phone.decisions.register(
        projectId,
        threadId,
        { id, kind: 'question', questions: request.questions },
        (answer, device) => {
          if (answer.kind !== 'question') return
          phone.questionsAnswered(projectId, threadId, device)
          this.answerQuestions(id, { answers: answer.answers })
        },
      )
      this.cleanups.set(id, () => {
        remove()
        untrack()
      })
    }
    return this.prompt(
      this.questions,
      { t: 'ask-user', id, projectId, threadId, request },
      { answers: request.questions.map(() => ''), cancelled: true },
      signal,
    )
  }

  answerQuestions(id: string, result: AskUserResult): void {
    this.settle(this.questions, id, result)
  }

  answerTaskCall(id: string, result: HostTaskCallResult): void {
    this.settle(this.taskCalls, id, result)
  }

  /** An app answered an approval. A prompt already settled ignores it. */
  answer(id: string, answer: HostApprovalAnswer): void {
    const resolution = answer.resolution ?? 'user'
    // Only the user grants: a prompt that settled any other way denies.
    const granted = answer.approved && resolution === 'user'
    this.settle(this.approvals, id, {
      approved: granted,
      remember: granted && answer.remember,
      ...(answer.grantScope ? { grantScope: answer.grantScope } : {}),
      ...(answer.device
        ? {
            device: {
              id: answer.device.id,
              label: answer.device.label,
              ...(answer.device.source ? { source: answer.device.source } : {}),
            },
          }
        : {}),
      resolution,
    })
  }

  answerDiff(id: string, approved: boolean): void {
    this.settle(this.diffs, id, approved)
  }

  answerSsh(id: string, response: SshPromptResponse): void {
    this.settle(this.ssh, id, response)
  }

  answerThreadPrompt(id: string, result: ThreadPromptResult): void {
    this.settle(this.threadPrompts, id, result)
  }

  /** Ask an app that just attached everything still waiting. */
  replay(send: (message: HostToApp) => void): void {
    for (const message of this.raised.values()) send(message)
  }

  pendingCount(): number {
    return this.raised.size
  }

  private prompt<T>(
    open: Map<string, OpenPrompt<T>>,
    message: PromptMessage,
    unanswered: T,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted === true) return Promise.resolve(unanswered)
    return new Promise((resolve) => {
      const onAbort = (): void => {
        this.settle(open, message.id, unanswered)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      open.set(message.id, {
        message,
        resolve: (answer): void => {
          signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      })
      this.raised.set(message.id, message)
      this.send(message)
    })
  }

  /** Settle a prompt of this kind; an id of another kind, or one settled, is ignored. */
  private settle<T>(open: Map<string, OpenPrompt<T>>, id: string, answer: T): void {
    const prompt = open.get(id)
    if (!prompt) return
    open.delete(id)
    this.raised.delete(id)
    this.cleanups.get(id)?.()
    this.cleanups.delete(id)
    this.send({ t: 'approval-cancel', id })
    prompt.resolve(answer)
  }
}
