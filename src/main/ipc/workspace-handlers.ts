import { BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { z } from 'zod'
import { revalidateStaleAcpModels, runAcpAutoSetup } from '../services/acp/acp-auto-setup.ts'
import { initAgentsRegistry } from '../services/agents/agents-registry.ts'
import { perfSpan, perfSyncSpan } from '../services/diagnostics/perf-trace.ts'
import { pendingWorkspaceTrustOffer } from '../services/approval.ts'
import { listUnsandboxedProjectHooks } from '../services/hooks/copse-adapter.ts'
import { readProjectMcpConsent, setWorkspaceTrustAndReload } from '../services/mcp/mcp-registry.ts'
import {
  approveProjectMcpConfig,
  revokeProjectMcpConfig,
} from '../services/mcp/project-mcp-consent.ts'
import { scaffoldProject } from '../services/project-scaffold.ts'
import {
  prepareProjectCreation,
  ProjectCreationPathError,
} from '../services/project-creation-path.ts'
import { registerSkillTools } from '../services/registry-bootstrap.ts'
import { startWorkspaceIndexing } from '../services/search/workspace-indexing.ts'
import { isWorkspaceTrusted } from '../services/security/workspace-trust.ts'
import { initSkillsRegistry } from '../services/skills/skills-registry.ts'
import { getSshConnectionManager } from '../services/ssh-workspace/connection-manager.ts'
import { getSetting } from '../services/storage/settings.ts'
import type { ToolRegistry } from '../services/tool-registry.ts'
import { WorkspaceActivation } from '../services/workspace-activation.ts'
import { prepareWorkspaceConnection } from '../services/workspace-connection.ts'
import {
  assertAllowedWorkspaceRoot,
  getWorkspaceRoot,
  registerAllowedWorkspaceRoot,
  resolveSshHostForWorkspaceRoot,
  seedAllowedWorkspaceRoots,
  setWorkspaceRoot,
  workspaceProjectsToSeed,
  type WorkspaceProjectRef,
} from '../services/workspace.ts'
import { storageGet } from '../services/storage/storage.ts'
import { recordArrayOrEmpty } from '@shared/unknown-value.ts'
import { confirmNativeAction } from '../services/native-human-confirmation.ts'
import { nativeConfirmationPages } from '../services/native-confirmation-pages.ts'
import { isProjectSandboxEnabled } from '../project-sandbox/spawn.ts'
import { broadcastToAppWindows } from '../windows/app-window-broadcast.ts'
import {
  assertMainFrameSender,
  IpcValidationError,
  parseIpcArgs,
  zPathString,
} from './ipc-guards.ts'

export function storedWorkspaceProjects(): WorkspaceProjectRef[] {
  return recordArrayOrEmpty(storageGet('projects')).flatMap((project) => {
    const path = project['path']
    const sshHost = project['sshHost']
    if (typeof path !== 'string') return []
    return [typeof sshHost === 'string' ? { path, sshHost } : { path }]
  })
}

function workspaceTrustConfirmation(
  root: string,
  configs: unknown,
  hooks: readonly { event: string; command: string }[],
): { title: string; detail: string; approveLabel: string } {
  const safeJson = (value: unknown): string =>
    JSON.stringify(value).replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
      (char) =>
        char
          .split('')
          .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
          .join(''),
    )
  const details = [
    `Folder: ${safeJson(root)}`,
    'Trust only folders you know. Copse will use project instructions and allow project hooks and MCP servers to run.',
    ...(isProjectSandboxEnabled()
      ? ['Eligible sandboxed commands can be approved automatically according to your permissions.']
      : []),
    ...hooks.map(
      ({ event, command }) => `Hook outside the sandbox (${safeJson(event)}): ${safeJson(command)}`,
    ),
    `MCP configuration: ${safeJson(configs)}`,
  ].join('\n')
  if (nativeConfirmationPages(details).length > 3)
    throw new IpcValidationError('Project trust details are too long to confirm safely')
  return { title: 'Trust this project?', detail: details, approveLabel: 'Trust project' }
}

export function registerWorkspaceHandlers(
  win: BrowserWindow,
  registry: ToolRegistry,
  reloadMcpForWorkspace: () => void,
): void {
  ipcMain.handle('workspace:open', async (event) => {
    assertMainFrameSender(event, win)
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    if (result.canceled || !result.filePaths[0]) return null
    const root = await registerAllowedWorkspaceRoot(result.filePaths[0])
    setWorkspaceRoot(root)
    reloadMcpForWorkspace()
    // Scheduled, not awaited — index builds must not block the renderer's
    // swap to the full layout; the footer indicator reports progress.
    startWorkspaceIndexing(root, { kind: 'local' })
    await initSkillsRegistry()
    await initAgentsRegistry()
    registerSkillTools(registry)
    return root
  })

  // Create a brand-new project folder under a user-chosen parent directory:
  // mkdir the folder, write starter AGENT.md + README.md, `git init` it, and
  // register it through the same allowed-root trust boundary as Open Folder.
  // Returns the canonical new path, or null if the parent was cancelled.
  // The user's home directory, used to default the New project dialog's parent
  // when no prior local project gives a better guess. Treated as a data value
  // (not a workspace root), so it is never registered as allowed.
  ipcMain.handle('workspace:get-home-directory', (event) => {
    assertMainFrameSender(event, win)
    return homedir()
  })

  // Parent-directory picker for the "New project" dialog's Browse button. This
  // is a bare pick — it does NOT register the chosen folder as a workspace root
  // (the project folder created under it is registered by `workspace:create-project`).
  ipcMain.handle('workspace:pick-parent-directory', async (event) => {
    assertMainFrameSender(event, win)
    const result = await dialog.showOpenDialog(win, {
      title: 'Choose a parent directory for the new project',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (result.canceled || !result.filePaths[0]) return null
    return result.filePaths[0]
  })

  // Create a brand-new project folder under a caller-chosen parent directory:
  // mkdir the folder, write starter AGENT.md + README.md, `git init` it, and
  // register it through the same allowed-root trust boundary as Open Folder.
  ipcMain.handle(
    'workspace:create-project',
    async (event, rawName: unknown, rawParent: unknown) => {
      assertMainFrameSender(event, win)
      const name = parseIpcArgs(z.string().trim().min(1).max(200), [rawName])
      const parentDir = parseIpcArgs(zPathString, [rawParent])
      const { projectPath, projectMissing } = await prepareProjectCreation({
        parentDir,
        name,
        confirm: async (canonicalPath) =>
          await confirmNativeAction(event.sender, {
            title: 'Create project folder?',
            detail: `Create and open ${JSON.stringify(canonicalPath)}? Copse will write starter files there and grant this project access to that folder.`,
            approveLabel: 'Create project',
          }),
      }).catch((error: unknown) => {
        if (error instanceof ProjectCreationPathError) throw new IpcValidationError(error.message)
        throw error
      })
      await scaffoldProject(projectPath, name, projectMissing)
      const root = await registerAllowedWorkspaceRoot(projectPath)
      return root
    },
  )

  ipcMain.handle('workspace:get', (event) => {
    assertMainFrameSender(event, win)
    return getWorkspaceRoot()
  })

  const workspaceActivations = new WeakMap<WebContents, WorkspaceActivation>()
  ipcMain.handle('workspace:set', async (event, root: unknown, sshHostArg?: unknown) => {
    assertMainFrameSender(event, win)
    const parsedRoot = parseIpcArgs(zPathString, [root])
    const explicitSshHost = parseIpcArgs(z.string().max(128).optional(), [sshHostArg])
    let activation = workspaceActivations.get(event.sender)
    if (!activation) {
      activation = new WorkspaceActivation()
      workspaceActivations.set(event.sender, activation)
    }
    const assertCurrentSelection = activation.begin()
    // Each phase is timed separately (COPSE_PERF=1) so a slow switch names the
    // phase, and `loop:stall` records show which of them held the event loop.
    const projects = perfSyncSpan('workspace-set:read-projects', storedWorkspaceProjects)
    const sshHost = perfSyncSpan('workspace-set:resolve-ssh', () =>
      resolveSshHostForWorkspaceRoot(parsedRoot, explicitSshHost),
    )
    await perfSpan(
      'workspace-set:seed',
      () => seedAllowedWorkspaceRoots(workspaceProjectsToSeed(projects, parsedRoot, sshHost)),
      { projects: projects.length },
    )
    assertCurrentSelection()
    const canonical = await perfSpan('workspace-set:assert', () =>
      assertAllowedWorkspaceRoot(parsedRoot, sshHost),
    )
    assertCurrentSelection()
    if (sshHost) {
      const connections = getSshConnectionManager()
      await prepareWorkspaceConnection({
        enabled: getSetting('sshWorkspaceEnabled', false),
        connected: connections.getConnection(sshHost) !== null,
        connect: () => connections.connect(sshHost),
      })
    }
    assertCurrentSelection()
    perfSyncSpan('workspace-set:set-root', () => {
      setWorkspaceRoot(canonical)
    })
    perfSyncSpan('workspace-set:mcp-reload', reloadMcpForWorkspace)
    perfSyncSpan('workspace-set:start-indexing', () => {
      startWorkspaceIndexing(
        canonical,
        sshHost ? { kind: 'ssh', hostId: sshHost, remoteRoot: canonical } : { kind: 'local' },
      )
    })
    // Do NOT block the IPC response (and therefore the renderer's boot / first
    // paint) on the skills scan. It re-scans user + bundled + workspace skill
    // roots and, when the workspace index build is churning the event loop, can
    // take many seconds — which left the UI stuck on "loading" because
    // `api.workspace.set` never returned. Populate skills in the background and
    // register their tools when ready; the window renders immediately.
    void initSkillsRegistry()
      .then(() => {
        registerSkillTools(registry)
      })
      .catch((err: unknown) => {
        console.warn('[skills] background init failed:', err)
      })
    void initAgentsRegistry().catch((err: unknown) => {
      console.warn('[agents] background init failed:', err)
    })
    // Now a workspace is available, refresh any ACP model caches that have aged
    // past the TTL. Fire-and-forget: the picker reads settings live, so fresh
    // models (e.g. a new Opus release) appear on its next open without blocking
    // boot or requiring a manual "Detect models".
    revalidateStaleAcpModels()
    // Register any already-installed ACP presets so a detected agent (e.g.
    // `claude`, `codex` on PATH) lands in the model picker without the user
    // having to open Settings → ACP agents first. Fire-and-forget for the same
    // reason as above; registering a preset with no package to install never
    // shows an approval dialog, so this stays silent in the common case. Skipped
    // under the e2e harness: specs seed `registeredAcpAgents` explicitly, and
    // this would otherwise pick up whatever ACP CLIs happen to be on the
    // developer's own PATH.
    if (process.env['COPSE_E2E'] !== '1') {
      void runAcpAutoSetup(new AbortController().signal).catch((err: unknown) => {
        console.warn('[acp] auto-setup on workspace open failed:', err)
      })
    }
    return canonical
  })

  ipcMain.handle('workspace:is-trusted', (event) => {
    assertMainFrameSender(event, win)
    return isWorkspaceTrusted(getWorkspaceRoot())
  })
  ipcMain.handle(
    'workspace:set-trusted',
    async (event, trusted: unknown, rawExpected?: unknown) => {
      assertMainFrameSender(event, win)
      const root = getWorkspaceRoot()
      if (!root) throw new IpcValidationError('No workspace open')
      if (typeof trusted !== 'boolean') throw new IpcValidationError('trusted must be a boolean')
      // A caller that asked about one project names it, so a workspace switch from
      // another window between its check and this call cannot redirect the trust.
      const expected =
        rawExpected === undefined ? undefined : parseIpcArgs(zPathString.min(1), [rawExpected])
      if (expected !== undefined && expected !== root) {
        throw new IpcValidationError('The workspace changed; trust was not changed')
      }
      // Spawning project MCP servers is the code-execution sink, so trusting a workspace
      // is a privileged action — only the main frame may request it (issue #100).
      if (trusted) {
        const [consent, unsandboxedHooks] = await Promise.all([
          readProjectMcpConsent(root),
          listUnsandboxedProjectHooks(root),
        ])
        if (getWorkspaceRoot() !== root)
          throw new IpcValidationError('Workspace changed before confirmation')
        if (
          !(await confirmNativeAction(
            event.sender,
            workspaceTrustConfirmation(root, consent.configs, unsandboxedHooks),
          ))
        )
          throw new IpcValidationError('Workspace trust was not confirmed')
        if (getWorkspaceRoot() !== root)
          throw new IpcValidationError('Workspace changed during confirmation')
        await approveProjectMcpConfig(consent)
      } else {
        await revokeProjectMcpConfig(root)
      }
      const statuses = await setWorkspaceTrustAndReload(registry, root, trusted)
      broadcastToAppWindows('mcp:status-changed', statuses)
      return statuses
    },
  )
  // Trust the project a shell prompt said was the only reason it asked. The
  // renderer names the prompt, not a path: the root is the one main attached to
  // that still-open request, so this can only ever trust what a prompt offered.
  // It does not answer the prompt; the user still approves or rejects it.
  // What the consent for a prompt's trust offer must show, read from the root
  // that prompt would trust rather than the process-global workspace: with two
  // windows those differ, and the `sandbox: false` hooks listed at consent
  // (hooks plan decision 7) must be the ones trusting would let run.
  ipcMain.handle('workspace:trust-offer-details', async (event, rawId: unknown) => {
    assertMainFrameSender(event, win)
    const id = parseIpcArgs(z.string().min(1).max(200), [rawId])
    const root = pendingWorkspaceTrustOffer(id)
    if (root === null) return null
    return { name: basename(root), unsandboxedHooks: await listUnsandboxedProjectHooks(root) }
  })
  ipcMain.handle('workspace:trust-from-approval', async (event, rawId: unknown) => {
    assertMainFrameSender(event, win)
    const id = parseIpcArgs(z.string().min(1).max(200), [rawId])
    const root = pendingWorkspaceTrustOffer(id)
    if (root === null) throw new IpcValidationError('That prompt no longer offers trust')
    // The renderer's click is not a user gesture main can trust, so trusting from a
    // prompt takes the same native confirmation and MCP consent as workspace:set-trusted.
    const [consent, unsandboxedHooks] = await Promise.all([
      readProjectMcpConsent(root),
      listUnsandboxedProjectHooks(root),
    ])
    if (pendingWorkspaceTrustOffer(id) !== root)
      throw new IpcValidationError('That prompt no longer offers trust')
    if (
      !(await confirmNativeAction(
        event.sender,
        workspaceTrustConfirmation(root, consent.configs, unsandboxedHooks),
      ))
    )
      throw new IpcValidationError('Workspace trust was not confirmed')
    if (pendingWorkspaceTrustOffer(id) !== root)
      throw new IpcValidationError('That prompt no longer offers trust')
    await approveProjectMcpConfig(consent)
    const statuses = await setWorkspaceTrustAndReload(registry, root, true)
    broadcastToAppWindows('mcp:status-changed', statuses)
    return true
  })
}
