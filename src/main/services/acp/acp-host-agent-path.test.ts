import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { hostAgentPath, setHostAgentSetup } from './acp-host-agent-path.ts'
import { clearRemoteAgentPathCacheForTests } from './acp-ssh-transport.ts'

afterEach(() => {
  setHostAgentSetup(null)
  clearRemoteAgentPathCacheForTests()
})

describe("a coding agent started by Copse's worker on an SSH host", () => {
  it('is started as anywhere else outside such a worker', async () => {
    assert.equal(await hostAgentPath('sh'), undefined)
  })

  it("starts on the host's login PATH that finds it", async () => {
    setHostAgentSetup('dev box')
    const path = await hostAgentPath('sh')
    assert.ok(path !== undefined && path.split(':').length > 0, 'a PATH was read')
  })
})
