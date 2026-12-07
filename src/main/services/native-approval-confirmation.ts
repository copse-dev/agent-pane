import type { WebContents } from 'electron'
import { protectedShellChoices, type ApprovalRequest, type ApprovalResponse } from './approval.ts'
import { chooseNativeAction, confirmNativeAction } from './native-human-confirmation.ts'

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

  return confirmNativeAction(sender, { title: request.title, detail }, signal)
}

/** The request and grant options come entirely from main's pending approval. */
export function chooseNativeShellApproval(
  sender: WebContents,
  request: ApprovalRequest,
  signal: AbortSignal,
): Promise<string | null> {
  const choices = protectedShellChoices(request)
  const detail = [
    request.bodyAdvice,
    request.body,
    request.bodyMarkdown,
    request.bodyFooter,
    ...(choices.some((choice) => choice.id === 'remember')
      ? [`Remember scope: ${request.rememberSubject ?? ''}`]
      : []),
  ]
    .filter((part) => part !== undefined)
    .join('\n\n')
  return chooseNativeAction(sender, { title: request.title, detail, choices }, signal)
}
