import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { normalizeToolExecuteResult } from '@shared/types'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'
import { resolveSavedMachine, savedMachineTool } from './saved-machine-tool.ts'
import { activeBridgeToolNames } from '../services/acp/acp-native-bridge.ts'
import { runWithActiveRunIdentity } from '../services/active-run-identity.ts'
import { createRegistry } from '../services/registry-bootstrap.ts'
import { setPermissionGateForTests } from '../services/tool-registry.ts'
import {
  resetSshConnectionManagerForTests,
  setSshTransportFactory,
} from '../services/ssh-workspace/connection-manager.ts'
import { SAVED_MACHINE_LOOKUP } from '../services/saved-machine-availability.ts'
import { runWithExplicitSettings } from '../services/storage/settings-context.ts'
import { getSetting, setSetting } from '../services/storage/settings.ts'
import { storageGet, storageSet } from '../services/storage/storage.ts'
import { threadExecutionContextStorage } from '../services/thread-execution-context-store.ts'

const mini: SshWorkspaceHost = {
  id: 'office-mini',
  label: 'Mac mini',
  host: 'mini-alias',
  user: 'private-account',
  identityFile: '/private/secret-key',
  knownHostsFile: '/private/pins',
  forwardAgent: true,
}
const studio: SshWorkspaceHost = { id: 'studio', label: 'Studio', host: 'studio-alias' }
const sources = (): Parameters<typeof resolveSavedMachine>[1] => ({
  sshHosts: () => [mini, studio],
  sshState: (hostId) =>
    hostId === mini.id
      ? {
          hostId: mini.id,
          label: mini.label,
          target: 'private-account@private.address',
          status: 'connected',
          capabilities: {
            os: 'Darwin',
            arch: 'arm64',
            shell: '/bin/zsh',
            home: '/private/home',
            git: true,
            rg: false,
            warnings: ['private connection warning'],
          },
        }
      : undefined,
  pairedMachines: () => [{ name: 'Model box', status: 'connected', models: [] }],
  sshEnabled: () => true,
  remoteAgentsEnabled: () => false,
})

describe('saved machine selection', () => {
  it('resolves one saved name, id or alias, without leaking host or credential material', () => {
    for (const name of [' mac MINI ', 'office-mini', 'mini-alias']) {
      const output = resolveSavedMachine(name, sources())
      assert.deepEqual(output, {
        kind: 'ssh',
        label: 'Mac mini',
        saved_host_id: 'office-mini',
        connection: 'connected',
        ssh_workspaces_enabled: true,
        remote_agents_enabled: false,
        observed_capabilities: { platform: 'macOS', git: true, rg: false },
        next: 'In Projects → Open remote project, select this saved host and choose the remote checkout. Continue in a thread for that project. This lookup did not connect or move the current thread.',
      })
      assert.doesNotMatch(JSON.stringify(output), /private|mini-alias|forwardAgent/)
    }
  })

  it('does not guess a DNS name or use a partial match', () => {
    for (const name of ['Mac', 'mac-mini', '*', 'mini-alias.local']) {
      assert.match(JSON.stringify(resolveSavedMachine(name, sources())), /not_found/)
    }
  })

  it('returns only the named saved record, even if it has no live connection', () => {
    const output = JSON.stringify(resolveSavedMachine('Studio', sources()))
    assert.match(output, /"saved_host_id":"studio"/)
    assert.match(output, /"connection":"not_connected"/)
    assert.match(output, /"observed_capabilities":null/)
    assert.doesNotMatch(output, /Mac mini|Model box/)
  })

  it('does not pick between duplicate SSH labels or between SSH and model pairing', () => {
    const base = sources()
    assert.match(
      JSON.stringify(
        resolveSavedMachine('Mac mini', {
          ...base,
          sshHosts: () => [mini, { ...studio, label: mini.label }],
        }),
      ),
      /ambiguous/,
    )
    const output = JSON.stringify(
      resolveSavedMachine('Mac mini', {
        ...base,
        pairedMachines: () => [{ name: 'Mac mini', status: 'connected', models: [] }],
      }),
    )
    assert.match(output, /ambiguous/)
    assert.doesNotMatch(output, /"saved_host_id"/)
  })

  it('does not treat a model-only pairing as a route to shell or files', () => {
    const output = JSON.stringify(
      resolveSavedMachine('Model box', {
        ...sources(),
        sshState: () => assert.fail('does not inspect SSH state for this pairing'),
      }),
    )
    assert.match(output, /paired_models_only/)
    assert.match(output, /not file or shell access/)
    assert.doesNotMatch(output, /"saved_host_id"/)
  })

  it('reports disabled SSH without implying a route is ready or changing preferences', () => {
    const output = JSON.stringify(
      resolveSavedMachine('Studio', {
        ...sources(),
        sshEnabled: () => false,
        remoteAgentsEnabled: () => assert.fail('SSH is disabled'),
      }),
    )
    assert.match(output, /"ssh_workspaces_enabled":false/)
    assert.match(output, /"remote_agents_enabled":false/)
    assert.match(output, /Enable SSH workspaces in Settings → Machines/)
  })

  it('omits raw connection errors and any stale capability report', () => {
    const base = sources()
    const state = base.sshState(mini.id)
    assert.ok(state)
    const output = JSON.stringify(
      resolveSavedMachine('Mac mini', {
        ...base,
        sshState: () => ({ ...state, status: 'error', lastError: 'private auth failure' }),
      }),
    )
    assert.match(output, /"connection":"error"/)
    assert.match(output, /"observed_capabilities":null/)
    assert.doesNotMatch(output, /private/)
  })
})

describe('saved machine lookup in the desktop tool registry', () => {
  let projects: unknown
  let previousHosts: SshWorkspaceHost[]
  let previousEnabled: boolean
  const local = { id: 'lookup-local', name: 'Local', path: '/lookup/local' }
  const remote = {
    id: 'lookup-remote',
    name: 'Remote',
    path: '/lookup/remote',
    sshHost: 'office-mini',
  }
  const threadId = 'lookup-thread'
  const run = <T>(project: typeof local, action: () => T): T =>
    threadExecutionContextStorage.run(
      {
        projectId: project.id,
        projectRoot: project.path,
        root: project.path,
        threadId,
        branch: null,
        checkoutMode: 'shared',
      },
      () => runWithActiveRunIdentity(threadId, action),
    )
  const execute = (
    signal = new AbortController().signal,
  ): ReturnType<typeof savedMachineTool.execute> =>
    savedMachineTool.execute({ name: 'Mac mini' }, signal)

  beforeEach(async () => {
    projects = storageGet('projects')
    previousHosts = getSetting('sshWorkspaceHosts', [])
    previousEnabled = getSetting('sshWorkspaceEnabled', false)
    storageSet('projects', [local, remote])
    await setSetting('sshWorkspaceHosts', [mini, studio])
    await setSetting('sshWorkspaceEnabled', true)
    setSshTransportFactory(() => assert.fail('lookup must not create any transport'))
  })
  afterEach(async () => {
    setPermissionGateForTests(null)
    resetSshConnectionManagerForTests()
    storageSet('projects', projects)
    await setSetting('sshWorkspaceHosts', previousHosts)
    await setSetting('sshWorkspaceEnabled', previousEnabled)
  })

  it('registers the real lookup and exposes it to a local ACP thread only', async () => {
    const registry = createRegistry()
    assert.ok(registry.has(SAVED_MACHINE_LOOKUP))
    assert.ok(activeBridgeToolNames(local.id, registry).includes(SAVED_MACHINE_LOOKUP))
    assert.ok(!activeBridgeToolNames(remote.id, registry).includes(SAVED_MACHINE_LOOKUP))
    setPermissionGateForTests(async () => true)
    const output = normalizeToolExecuteResult(
      await run(local, () =>
        registry.execute(SAVED_MACHINE_LOOKUP, { name: 'Mac mini' }, new AbortController().signal),
      ),
    ).result
    assert.match(output, /"saved_host_id":"office-mini"/)
    assert.match(output, /"connection":"not_connected"/)
    assert.deepEqual(getSetting('sshWorkspaceHosts', []), [mini, studio])
  })

  it('refuses a completed, remote, or isolated run before exposing results', async () => {
    for (const output of [
      await execute(),
      await run(remote, execute),
      await run(local, () => runWithExplicitSettings({ values: {} }, execute)),
    ]) {
      assert.match(normalizeToolExecuteResult(output).result, /unavailable/)
      assert.doesNotMatch(normalizeToolExecuteResult(output).result, /office-mini|Mac mini/)
    }
  })

  it('honors a stopped turn before lookup', () => {
    const abort = new AbortController()
    abort.abort()
    assert.throws(() => run(local, () => execute(abort.signal)), { name: 'AbortError' })
  })
})
