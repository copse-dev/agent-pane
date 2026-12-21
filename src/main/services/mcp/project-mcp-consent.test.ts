import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpServerStatus } from '@shared/types/mcp.ts'
import { setWorkspaceRootForTest } from '../workspace.ts'
import { setWorkspaceTrusted } from '../security/workspace-trust.ts'
import { storageSet } from '../storage/storage.ts'
import { ToolRegistry } from '../tool-registry.ts'
import {
  acquireMcpToolScope,
  getMcpServerStatuses,
  listForwardableMcpServers,
  loadMcpServers,
  readProjectMcpConsent,
  shutdownMcpServers,
} from './mcp-registry.ts'
import { SandboxedStdioClientTransport } from './sandboxed-stdio-transport.ts'
import {
  approveProjectMcpConfig,
  isProjectMcpConfigApproved,
  projectMcpConsent,
  revokeProjectMcpConfig,
} from './project-mcp-consent.ts'

const APPROVALS_KEY = 'approvedProjectMcpConfigurations'

describe('project MCP consent', () => {
  afterEach(() => {
    storageSet(APPROVALS_KEY, [])
  })

  it('pins exact command, arguments, environment and working directory', async () => {
    storageSet(APPROVALS_KEY, [])
    const config = {
      name: 'project-server',
      transport: 'stdio' as const,
      command: '/usr/bin/node',
      args: ['server.js'],
      env: { MODE: 'safe' },
      cwd: '/project',
    }
    const reviewed = projectMcpConsent('/project', [config])
    assert.equal(isProjectMcpConfigApproved(reviewed), false)
    await approveProjectMcpConfig(reviewed)
    assert.equal(isProjectMcpConfigApproved(reviewed), true)
    for (const changed of [
      { ...config, command: '/bin/sh' },
      { ...config, args: ['other.js'] },
      { ...config, env: { MODE: 'unsafe' } },
      { ...config, cwd: '/tmp' },
    ]) {
      assert.equal(isProjectMcpConfigApproved(projectMcpConsent('/project', [changed])), false)
    }
    await revokeProjectMcpConfig('/project')
    assert.equal(isProjectMcpConfigApproved(reviewed), false)
  })

  it('checks the offscreen project’s trust and exact consent before starting its server', async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'copse-offscreen-consent-')))
    const offscreen = join(root, 'offscreen')
    const visible = join(root, 'visible')
    const source = join(offscreen, '.mcp.json')
    const registry = new ToolRegistry()
    const restoreRoot = setWorkspaceRootForTest(visible)
    const home = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
    const previousHome = process.env[home]
    const previousUserData = process.env['COPSE_PANEL_USER_DATA']
    process.env[home] = root
    process.env['COPSE_PANEL_USER_DATA'] = root
    t.after(async () => {
      await shutdownMcpServers()
      setWorkspaceTrusted(visible, false)
      setWorkspaceTrusted(offscreen, false)
      restoreRoot()
      if (previousHome !== undefined) process.env[home] = previousHome
      else if (home === 'HOME') delete process.env['HOME']
      else delete process.env['USERPROFILE']
      if (previousUserData === undefined) delete process.env['COPSE_PANEL_USER_DATA']
      else process.env['COPSE_PANEL_USER_DATA'] = previousUserData
      await rm(root, { recursive: true, force: true })
    })

    // Exercise real config discovery and consent. Stop at the sandboxed launch
    // boundary so the test also runs on hosts without a project sandbox.
    const start = t.mock.method(SandboxedStdioClientTransport.prototype, 'start', () =>
      Promise.reject(new Error('Reached the project launcher')),
    )
    const configure = (arg: string): Promise<void> =>
      writeFile(
        source,
        JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [arg] } } }),
      )
    const projectServer = (): McpServerStatus | undefined =>
      getMcpServerStatuses().find((server) => server.name === 'local')
    const loadOffscreen = async (): Promise<McpServerStatus> => {
      const scope = await acquireMcpToolScope(registry, offscreen)
      try {
        assert.equal(projectServer(), undefined)
        const server = scope.run(projectServer)
        assert.ok(server)
        assert.equal(server.source, source)
        return server
      } finally {
        await scope.release()
      }
    }

    await Promise.all([mkdir(visible), mkdir(offscreen)])
    await configure('--version')
    await approveProjectMcpConfig(await readProjectMcpConsent(offscreen))
    setWorkspaceTrusted(visible, true)
    await loadMcpServers(registry)
    assert.equal((await loadOffscreen()).state, 'untrusted')
    assert.equal(start.mock.callCount(), 0)

    setWorkspaceTrusted(visible, false)
    setWorkspaceTrusted(offscreen, true)
    assert.equal((await loadOffscreen()).error, 'Reached the project launcher')
    assert.equal(start.mock.callCount(), 1)

    await configure('--help')
    const changed = await loadOffscreen()
    assert.equal(changed.state, 'untrusted')
    assert.match(changed.error ?? '', /needs review/)
    assert.equal(start.mock.callCount(), 1)
    assert.equal(projectServer(), undefined)
  })

  it('never forwards project stdio to external agents and still pins reviewed HTTP definitions', async () => {
    storageSet(APPROVALS_KEY, [])
    const root = await mkdtemp(join(tmpdir(), 'copse-project-mcp-consent-'))
    const configPath = join(root, '.mcp.json')
    const previousUserData = process.env['COPSE_PANEL_USER_DATA']
    process.env['COPSE_PANEL_USER_DATA'] = root
    const restoreRoot = setWorkspaceRootForTest(root)
    setWorkspaceTrusted(root, true)
    const projectServers = async (): Promise<string[]> =>
      (await listForwardableMcpServers())
        .filter((config) => config.source === configPath)
        .map((config) => config.name)
    try {
      await writeFile(
        configPath,
        JSON.stringify({
          mcpServers: {
            project: { command: '/bin/echo' },
            remote: { url: 'https://example.invalid/mcp' },
          },
        }),
      )
      await writeFile(
        join(root, 'mcp.json'),
        JSON.stringify({ mcpServers: { user: { command: '/bin/echo' } } }),
      )
      assert.equal(
        (await listForwardableMcpServers()).find((config) => config.name === 'user')?.cwd,
        homedir(),
      )
      assert.deepEqual(await projectServers(), [])
      const reviewed = await readProjectMcpConsent(root)
      await approveProjectMcpConfig(reviewed)
      assert.deepEqual(await projectServers(), ['remote'])
      await writeFile(
        configPath,
        JSON.stringify({
          mcpServers: {
            project: { command: '/bin/sh' },
            remote: { url: 'https://example.invalid/mcp' },
          },
        }),
      )
      assert.deepEqual(await projectServers(), [])
    } finally {
      if (previousUserData === undefined) delete process.env['COPSE_PANEL_USER_DATA']
      else process.env['COPSE_PANEL_USER_DATA'] = previousUserData
      setWorkspaceTrusted(root, false)
      restoreRoot()
      await rm(root, { recursive: true, force: true })
    }
  })
})
