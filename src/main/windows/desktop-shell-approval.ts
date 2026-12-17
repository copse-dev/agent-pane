import { WebContentsView, type WebContents } from 'electron'
import { protectedDesktopChoices, type ApprovalRequest } from '../services/approval.ts'
import { withNativeConfirmationQueue } from '../services/native-human-confirmation.ts'
import { showProtectedChoices } from './protected-confirmation-overlay.ts'

/** The request and grant options come entirely from main's pending approval. */
export function chooseNativeShellApproval(
  sender: WebContents,
  request: ApprovalRequest,
  signal: AbortSignal,
): Promise<string | null> {
  const choices = protectedDesktopChoices(request)
  const detail = [
    request.bodyAdvice,
    request.body,
    request.bodyMarkdown,
    request.bodyFooter,
    ...(choices.some((choice) => choice.id === 'remember')
      ? [`Remember scope: ${request.rememberSubject ?? request.subject ?? ''}`]
      : []),
  ]
    .filter((part) => part !== undefined)
    .join('\n\n')
  return withNativeConfirmationQueue(sender, signal, null, () =>
    showProtectedChoices(sender, { title: request.title, detail, choices }, signal),
  )
}

/** The sidecar has no isolated Electron child view; it keeps the existing native approval path. */
export const desktopShellChooserAvailable = typeof WebContentsView === 'function'
