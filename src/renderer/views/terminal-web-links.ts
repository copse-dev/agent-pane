import type { ILinkHandler } from '@xterm/xterm'
import type { ApiClient } from '../../preload/api.d.ts'

/**
 * xterm's default OSC 8 handler opens a blank popup before assigning the URL,
 * which Electron blocks. Send the target directly to main's external-link
 * review. Only main can confirm and open the canonical destination.
 */
export function createTerminalWebLinkHandler(
  shell: Pick<ApiClient['shell'], 'openExternal'>,
): ILinkHandler {
  const pending = new Set<string>()
  return {
    activate: (_event, uri): void => {
      if (!/^https?:\/\//.test(uri) || pending.has(uri)) return
      pending.add(uri)
      void shell
        .openExternal(uri)
        .catch((error: unknown) => {
          console.warn('Could not open terminal link', error)
        })
        .finally(() => {
          pending.delete(uri)
        })
    },
  }
}
