import { resolve } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'

interface TempWriteApproval {
  readonly command: string
  readonly root: string
  readonly threadId: string | null
  readonly targets: readonly string[]
}

interface ToolCallRoute {
  readonly toolName: string
  tempWrite: TempWriteApproval | null
  consumed: boolean
  active: boolean
}

const calls = new AsyncLocalStorage<ToolCallRoute>()

/** Main-owned authority for one registry invocation, including its gate and runner. */
export async function withToolCallRoute<T>(
  toolName: string,
  run: () => T | Promise<T>,
): Promise<T> {
  const call: ToolCallRoute = { toolName, tempWrite: null, consumed: false, active: true }
  return calls.run(call, async () => {
    try {
      return await run()
    } finally {
      // Detached async work inherits ALS too; completing the invocation revokes it.
      call.active = false
    }
  })
}

/** Fixed macOS temp alias; never follow an agent-controlled target symlink. */
export function canonicalTempWriteTargets(targets: readonly string[]): string[] {
  return targets.map((target) => resolve(target).replace(/^\/tmp(?=\/)/, '/private/tmp'))
}

/** Only the native shell runner consumes this contained-write approval. */
export function canRetainTempWriteApproval(): boolean {
  const call = calls.getStore()
  return call?.toolName === 'run_shell' && call.active && call.tempWrite === null && !call.consumed
}

export function retainTempWriteApproval(
  command: string,
  root: string,
  threadId: string | null,
  targets: readonly string[],
): boolean {
  const call = calls.getStore()
  if (!call || !canRetainTempWriteApproval()) return false
  call.tempWrite = Object.freeze({
    command,
    root,
    threadId,
    targets: Object.freeze(canonicalTempWriteTargets(targets)),
  })
  return true
}

/** A consumed or mismatched narrow approval can never become a host execution. */
export function consumeTempWriteApproval(
  command: string,
  root: string,
  threadId: string | null,
): readonly string[] | null {
  const call = calls.getStore()
  if (!call?.tempWrite) return null
  const approval = call.tempWrite
  if (
    !call.active ||
    call.toolName !== 'run_shell' ||
    call.consumed ||
    approval.command !== command ||
    approval.root !== root ||
    approval.threadId !== threadId
  ) {
    throw new Error(
      'Temporary write approval no longer matches this command. Request approval again.',
    )
  }
  call.consumed = true
  return approval.targets
}
