import { isProjectSandboxEnabled } from '../../project-sandbox/enabled.ts'
import { getPluginToolRuntimeController } from '../plugins/plugin-tool-controller.ts'
import type { WorkerCapabilities } from '../worker-protocol/worker-capabilities.ts'

/**
 * What this turn host can run, for its hello. It runs Copse's own loop, and an
 * external coding agent's session when it is this computer's resident host
 * (`externalAgents`): the agent is its child, so it outlives the app with the
 * host (`docs/plans/harness-worker-roadmap.md`, R4). It runs no remote agent
 * and no ChatGPT sign-in it could not save, and a plugin runtime only once it
 * has a controller to start one with. Its sandbox is the one its runtime set
 * up at boot. It has no agent's browser: that needs Electron.
 */
export function turnHostCapabilities(options: { externalAgents: boolean }): WorkerCapabilities {
  return {
    roles: ['turns'],
    models: { chatgptPlan: false, externalAgents: options.externalAgents, remoteAgents: false },
    pluginRuntimes: getPluginToolRuntimeController() !== null,
    sandbox: isProjectSandboxEnabled(),
    // The agent's browser drives Electron's web contents, which a host run as
    // plain Node does not have.
    browserTools: false,
  }
}
