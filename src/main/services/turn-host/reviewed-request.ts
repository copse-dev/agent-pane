import type { parseAgentRunPayload } from '@copse/agent/parse-agent-run-payload.ts'
import type { AgentDispatchRequest, MachineAgentDispatchRequest } from '../agent-dispatcher.ts'
import { acceptReviewedUserMessage } from '../thread-store.ts'
import {
  MACHINE_DISPLAY_MAX,
  type ReviewedMachineTurn,
  type ReviewedTurn,
} from './reviewed-turn.ts'

/**
 * The turn main's protected review approved, as the dispatcher runs it in
 * process: the approved prompt, the history and plan frozen before review,
 * and acceptance of the prompt once this host owns the thread. Main already
 * claimed the optimistic bubble's one-use receipt, so acceptance keeps that
 * bubble when the transcript still holds it unaccepted.
 */
export function reviewedRequest(
  projectId: string,
  threadId: string,
  payload: ReturnType<typeof parseAgentRunPayload>,
  reviewed: ReviewedTurn,
): AgentDispatchRequest {
  const optimisticMessageId = reviewed.optimisticMessageId
  return {
    projectId,
    threadId,
    payload: { ...payload, userContent: reviewed.content },
    protectedHistory: reviewed.history,
    protectedPlan: reviewed.plan,
    protectedHumanStart: {
      content: reviewed.content,
      ...(reviewed.preserveOptimisticDisplay === true
        ? { preserveOptimisticDisplay: true as const }
        : {}),
      ...(reviewed.preserveOptimisticDisplay === true && reviewed.attachments !== undefined
        ? { attachments: reviewed.attachments }
        : {}),
      acceptMessageId: () =>
        acceptReviewedUserMessage(
          projectId,
          threadId,
          optimisticMessageId !== undefined
            ? { messageId: optimisticMessageId, claim: () => true }
            : undefined,
        ),
    },
  }
}

/**
 * Main's continuation of a turn, as the dispatcher runs a machine turn: the
 * prompt main settled on, the history and plan main froze, and the
 * transcript line main chose. Nobody's message is accepted for it.
 */
export function machineRequest(
  projectId: string,
  threadId: string,
  payload: ReturnType<typeof parseAgentRunPayload>,
  machine: ReviewedMachineTurn,
  reviewed: ReviewedTurn,
): MachineAgentDispatchRequest {
  return {
    projectId,
    threadId,
    operationId: machine.operationId,
    turnTreeId: machine.turnTreeId,
    display: { content: machine.display },
    canonicalPrompt: true,
    payload: { ...payload, userContent: reviewed.content },
    protectedHistory: reviewed.history,
    protectedPlan: reviewed.plan,
  }
}

/**
 * The app's end of {@link machineRequest}: a machine turn main settled on, as
 * the raw payload and reviewed turn a host's `dispatch` carries. Null for a
 * turn with no transcript line, which stays in the app.
 */
export function hostMachineDispatch(
  request: MachineAgentDispatchRequest,
  frozen: Pick<ReviewedTurn, 'history' | 'plan'>,
): { payload: string; reviewed: ReviewedTurn } | null {
  if (request.display === undefined || request.display === 'hidden') return null
  const { userContent, ...rest } = request.payload
  return {
    payload: JSON.stringify({ ...rest, content: userContent }),
    reviewed: {
      content: userContent,
      history: frozen.history,
      plan: frozen.plan,
      machine: {
        operationId: request.operationId,
        turnTreeId: request.turnTreeId,
        // A person's edit in protected review is theirs, of any length: cut
        // to what the host takes, so the dispatch is not dropped there.
        display: request.display.content.slice(0, MACHINE_DISPLAY_MAX),
      },
    },
  }
}
