import type { ApiClient } from '../../preload/api.d.ts'

/**
 * Called only from an explicit remote-project or add-machine action. Main
 * presents the one protected question. An unavailable read must not propose
 * enabling anything. Callers wait for the decision before reading host data.
 */
export async function ensureSshWorkspacesEnabled(
  api: ApiClient,
  active: () => boolean = () => true,
): Promise<void> {
  if ((await api.settings.get('sshWorkspaceEnabled')) === true || !active()) return
  await api.settings.set('sshWorkspaceEnabled', true)
}
