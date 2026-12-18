import type { TerminalPermissionOptions } from '../services/security/permission-gate.ts'

interface TerminalConsentDependencies<T extends { root: string; checkoutMode?: string }> {
  checkGate: (options: TerminalPermissionOptions) => Promise<boolean>
  confirmFullAccountAccess: (root: string, warning?: string) => Promise<boolean>
  confirmUnconfinedProject?: (root: string, warning: string) => Promise<boolean | 'deferred'>
  resolveExecution: () => Promise<T>
  isConfined: (execution: T) => boolean
  inspectLocalProjectExecution?: () => Promise<T | null>
  isLocalProjectExecution?: (execution: T) => boolean
}

/** One terminal creation owns its own native decision. Never retain it for the next call. */
export async function authorizeTerminalOpening<T extends { root: string; checkoutMode?: string }>(
  input: { projectRoot: string | null; explicitLocalRoot: string | null },
  deps: TerminalConsentDependencies<T>,
): Promise<{ execution: T; confined: boolean; revalidateProjectConsent?: () => Promise<void> }> {
  const { projectRoot, explicitLocalRoot } = input
  const confirmed: { root: string | null } = { root: null }
  const projectDecision: { execution?: T } = {}
  const permitted = await deps.checkGate(
    explicitLocalRoot === null
      ? {
          projectRoot,
          ...(deps.inspectLocalProjectExecution
            ? {
                confirmUnconfinedLocal: async (warning: string): Promise<boolean | undefined> => {
                  // The ordinary resolver can restore or adopt a worktree.
                  // Only inspect an existing checkout before asking for consent.
                  const execution = await deps.inspectLocalProjectExecution?.()
                  if (!execution || !deps.isLocalProjectExecution?.(execution)) return undefined
                  const decision = await (
                    deps.confirmUnconfinedProject ?? deps.confirmFullAccountAccess
                  )(execution.root, warning)
                  if (decision === 'deferred') {
                    throw new Error(
                      'Focus Copse and finish any open confirmation, then reopen the terminal',
                    )
                  }
                  if (!decision) return false
                  projectDecision.execution = execution
                  confirmed.root = execution.root
                  return true
                },
              }
            : {}),
        }
      : {
          projectRoot,
          remoteTarget: false,
          confirmUnconfinedLocal: async (warning): Promise<boolean> => {
            if (!(await deps.confirmFullAccountAccess(explicitLocalRoot, warning))) return false
            confirmed.root = explicitLocalRoot
            return true
          },
        },
  )
  if (!permitted) throw new Error('Terminal access was not approved')
  const execution = await deps.resolveExecution()
  if (
    projectDecision.execution &&
    (projectDecision.execution.root !== execution.root ||
      projectDecision.execution.checkoutMode !== execution.checkoutMode ||
      !deps.isLocalProjectExecution?.(execution))
  ) {
    throw new Error('Terminal destination changed; reopen it to confirm')
  }
  const confined = deps.isConfined(execution)
  // Only reuse the main-owned decision for the exact execution root it showed.
  if (!confined && execution.root !== confirmed.root) {
    if (!(await deps.confirmFullAccountAccess(execution.root))) {
      throw new Error('Terminal access was not confirmed')
    }
  }
  if (!projectDecision.execution) return { execution, confined }
  return {
    execution,
    confined,
    revalidateProjectConsent: async (): Promise<void> => {
      const current = await deps.inspectLocalProjectExecution?.()
      if (
        !current ||
        current.root !== execution.root ||
        current.checkoutMode !== execution.checkoutMode ||
        !deps.isLocalProjectExecution?.(current)
      ) {
        throw new Error('Terminal destination changed; reopen it to confirm')
      }
    },
  }
}
