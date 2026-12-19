/**
 * The main-process message boxes whose approve button comes first, as they are
 * shown. Kept free of Electron so the desktop shell's stand-in for the dialog
 * (`src/sidecar/electron-shim/message-box.ts`) is tested against these very
 * options: with no OS dialog to press, each must come back as Cancel.
 */

export interface ApproveFirstDialog {
  type: 'warning'
  buttons: [approve: string, cancel: string]
  defaultId: 1
  cancelId: 1
  message: string
  detail: string
}

/** "Send my keys" to an SSH host, for its turns while this computer is closed. */
export function sendKeysDialog(message: string, detail: string): ApproveFirstDialog {
  return {
    type: 'warning',
    buttons: ['Send my keys', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message,
    detail,
  }
}

/** Turning on "Keep running schedules after Copse closes". */
export const SCHEDULES_RUN_WHILE_CLOSED_DIALOG: ApproveFirstDialog = {
  type: 'warning',
  buttons: ['Keep running', 'Cancel'],
  defaultId: 1,
  cancelId: 1,
  message: 'Keep running schedules after Copse closes?',
  detail:
    'A background process stays on after you close Copse. Your enabled automations keep firing on time, using your API keys and changing your repositories while nobody is at this computer. Anything a run would ask you waits until you open Copse.',
}

/** Turning on "Keep the phone connected after Copse closes". */
export function mobileConnectedWhileClosedDialog(platform: NodeJS.Platform): ApproveFirstDialog {
  return {
    type: 'warning',
    buttons: ['Keep connected', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: 'Keep your phones connected after Copse closes?',
    detail: `A background process stays on after you close Copse and keeps serving the phones and browsers you have paired on your local network. From them, anyone holding one can read your threads, send messages that run turns or start new threads with their own worktree and branch, and approve commands on this computer while nobody is at it.${platform === 'linux' ? ' Closing the window then quits Copse, unless something still needs it open.' : ''}`,
  }
}

/**
 * One page of a native confirmation (`confirmNativeAction`). Its approve
 * button is the second, and Deny is both the default and the cancel button.
 */
export function confirmationPageDialog(options: {
  title: string
  page: string
  index: number
  pages: number
  approveLabel?: string
}): {
  type: 'warning'
  title: string
  message: string
  detail: string
  buttons: [deny: string, approve: string]
  defaultId: 0
  cancelId: 0
  noLink: true
} {
  const finalPage = options.index === options.pages - 1
  return {
    type: 'warning',
    title: 'Copse permission',
    message:
      options.pages === 1
        ? options.title
        : `${options.title} (${String(options.index + 1)}/${String(options.pages)})`,
    detail: options.page,
    buttons: ['Deny', finalPage ? (options.approveLabel ?? 'Approve') : 'Next page'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
}
