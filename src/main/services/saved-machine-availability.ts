import { getExplicitSettingsProfile } from './storage/settings-context.ts'
import { currentThreadExecutionContext } from './thread-execution-context-store.ts'
import { getLocalProjectRoot } from './workspace.ts'

export const SAVED_MACHINE_LOOKUP = 'lookup_saved_machine'

/** The registry is a desktop-profile feature, not an inventory for other hosts. */
export function isSavedMachineLookupOffered(name: string, projectId?: string): boolean {
  return (
    name !== SAVED_MACHINE_LOOKUP ||
    (projectId !== undefined &&
      !getExplicitSettingsProfile() &&
      !currentThreadExecutionContext()?.automation &&
      getLocalProjectRoot(projectId) !== null)
  )
}
