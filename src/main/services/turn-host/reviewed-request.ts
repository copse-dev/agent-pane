import type { parseAgentRunPayload } from '@copse/agent/parse-agent-run-payload.ts'
import type { AgentDispatchRequest } from '../agent-dispatcher.ts'
import { acceptReviewedUserMessage } from '../thread-store.ts'
import type { ReviewedTurn } from './reviewed-turn.ts'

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
