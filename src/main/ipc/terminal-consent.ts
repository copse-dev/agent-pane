import type { TerminalPermissionOptions } from '../services/security/permission-gate.ts'

interface TerminalConsentDependencies<T extends { root: string }> {
  checkGate: (options: TerminalPermissionOptions) => Promise<boolean>
  confirmFullAccountAccess: (root: string, warning?: string) => Promise<boolean>
  resolveExecution: () => Promise<T>
  isConfined: (execution: T) => boolean
}

/** One terminal creation owns its own native decision. Never retain it for the next call. */
export async function authorizeTerminalOpening<T extends { root: string }>(
  input: { projectRoot: string | null; explicitLocalRoot: string | null },
  deps: TerminalConsentDependencies<T>,
): Promise<{ execution: T; confined: boolean }> {
  const { projectRoot, explicitLocalRoot } = input
  const confirmed: { root: string | null } = { root: null }
  const permitted = await deps.checkGate(
    explicitLocalRoot === null
      ? { projectRoot }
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
  const confined = deps.isConfined(execution)
  // Only reuse the main-owned decision for the exact execution root it showed.
  if (!confined && execution.root !== confirmed.root) {
    if (!(await deps.confirmFullAccountAccess(execution.root))) {
      throw new Error('Terminal access was not confirmed')
    }
  }
  return { execution, confined }
}
