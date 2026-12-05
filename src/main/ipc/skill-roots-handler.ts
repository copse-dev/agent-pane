import type { IpcMainInvokeEvent } from 'electron'
import type { SkillsSourcesResult } from '@shared/types/skills.ts'
import { skillRootsSchema } from '../services/skills/skill-roots-schema.ts'
import { assertMainFrameSender, IpcValidationError } from './ipc-guards.ts'

interface SkillRootsDependencies<E> {
  /** A person confirms the folders natively; the renderer's click alone does not. */
  confirmRoots: (event: E, roots: readonly string[]) => Promise<boolean>
  setSetting: (key: string, value: unknown) => Promise<void>
  initSkillsRegistry: () => Promise<void>
  listSkillSources: () => SkillsSourcesResult
}

/** Keep authorization ahead of both persistence and discovery. */
export function createSkillRootsHandler<E extends Pick<IpcMainInvokeEvent, 'senderFrame'>>(
  win: Parameters<typeof assertMainFrameSender>[1],
  dependencies: SkillRootsDependencies<E>,
): (event: E, value: unknown) => Promise<SkillsSourcesResult> {
  return async (event, value) => {
    assertMainFrameSender(event, win)
    const roots = skillRootsSchema.safeParse(value)
    if (!roots.success)
      throw new IpcValidationError(
        'Extra skill folders must be at most 64 absolute paths, one per line',
      )
    if (!(await dependencies.confirmRoots(event, roots.data)))
      throw new IpcValidationError('Skill folders were not confirmed')
    await dependencies.setSetting('skillPluginPaths', roots.data)
    await dependencies.initSkillsRegistry()
    return dependencies.listSkillSources()
  }
}
