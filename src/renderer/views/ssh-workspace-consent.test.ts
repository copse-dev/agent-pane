import '../../../tests/setup-dom.ts'
import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createFakeApi } from '../fake-api.test-support.ts'
import { ensureSshWorkspacesEnabled } from '../controller/ssh-workspace-ui.ts'

it('requests only SSH enablement once and never reads or connects to a host', async () => {
  const api = createFakeApi()
  const proposals: unknown[] = []
  const original = api.settings.set
  api.settings.set = async (key, value): Promise<void> => {
    proposals.push([key, value])
    await original(key, value)
  }
  api.sshWorkspace.connect = (): Promise<never> =>
    Promise.reject(new Error('unexpected connection'))
  await ensureSshWorkspacesEnabled(api)
  await ensureSshWorkspacesEnabled(api)
  assert.deepEqual(proposals, [['sshWorkspaceEnabled', true]])
})

it('propagates a refused decision and makes no proposal when the settings read fails', async () => {
  const api = createFakeApi()
  let asked = 0
  api.settings.set = async (): Promise<never> => {
    asked++
    throw new Error('Setting change was not confirmed')
  }
  await assert.rejects(ensureSshWorkspacesEnabled(api), /not confirmed/)
  assert.equal(await api.settings.get('sshWorkspaceEnabled'), undefined)
  api.settings.get = async (): Promise<never> => {
    throw new Error('settings unavailable')
  }
  await assert.rejects(ensureSshWorkspacesEnabled(api), /settings unavailable/)
  assert.equal(asked, 1)
})
