import type { WebContents } from 'electron'
import type { ApprovalRequest, ApprovalResponse } from './approval.ts'
import { confirmNativeAction } from './native-human-confirmation.ts'
import { confirmHighRiskAction } from '../windows/high-risk-confirm.ts'
import { rememberedApprovalConfirmation } from './high-risk-confirmations.ts'

/** The app renderer proposes an answer; only this main-owned dialog can approve it. */
export async function confirmNativeApproval(
  sender: WebContents,
  request: ApprovalRequest,
  proposed: ApprovalResponse,
  signal: AbortSignal,
): Promise<boolean> {
  const grants = [
    proposed.remember
      ? (request.rememberLabel ?? request.approveLabel ?? 'Remember this permission.')
      : proposed.grantScope === 'turn-tree'
        ? 'Allow this request and the bounded retries below.'
        : (request.approveOnceLabel ?? 'Allow this request once.'),
    ...(proposed.grantScope === 'turn-tree'
      ? [request.turnTreeLeaseLabel ?? 'Allow bounded retries in this task.']
      : []),
  ]
  const detail = [
    request.bodyAdvice,
    request.body,
    request.bodyMarkdown,
    request.bodyFooter,
    ...(proposed.remember && request.rememberSubject
      ? [`Remember scope: ${request.rememberSubject}`]
      : []),
    '',
    ...grants,
  ]
    .filter((part) => part !== undefined)
    .join('\n\n')

  // Remembering a grant changes permissions beyond this request, so it is
  // asked in Copse's own window whatever the experimental switch says. A
  // one-off answer trusts the in-app question unless that switch is on.
  if (proposed.remember) {
    return confirmHighRiskAction(sender, rememberedApprovalConfirmation(request), signal)
  }
  return confirmNativeAction(sender, { title: request.title, detail }, signal)
}
