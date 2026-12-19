import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AcpAgentConfig } from '@shared/types/acp.ts'
import { hostAgentChoice } from './ssh-host-agent.ts'

const CLAUDE: AcpAgentConfig = {
  id: 'claude',
  title: 'Claude',
  command: 'claude-agent-acp',
  enabled: true,
}

function agents(...configured: AcpAgentConfig[]): (id: string) => AcpAgentConfig | null {
  return (id) => configured.find((agent) => agent.id === id) ?? null
}

describe("a coding agent's turn on an SSH host's worker", () => {
  it('leaves a turn on a model of its own alone', () => {
    assert.equal(
      hostAgentChoice('claude-sonnet-4-6', { remoteAgentsOn: true, agent: agents() }),
      null,
    )
  })

  it('goes only with agents on the remote machine turned on, for an agent set up here', () => {
    assert.ok(
      'cannot' in
        (hostAgentChoice('acp:claude', { remoteAgentsOn: false, agent: agents(CLAUDE) }) ?? {}),
    )
    assert.ok(
      'cannot' in
        (hostAgentChoice('acp:other', { remoteAgentsOn: true, agent: agents(CLAUDE) }) ?? {}),
    )
    assert.deepEqual(
      hostAgentChoice('acp:claude#opus', { remoteAgentsOn: true, agent: agents(CLAUDE) }),
      {
        agent: CLAUDE,
      },
    )
  })

  it('keeps an agent with environment variables in the app, and sends none of them', () => {
    const withToken = { ...CLAUDE, env: { ANTHROPIC_API_KEY: 'sk-secret' } }
    const choice = hostAgentChoice('acp:claude', { remoteAgentsOn: true, agent: agents(withToken) })
    assert.ok(choice !== null && 'cannot' in choice)
    assert.ok(!JSON.stringify(choice).includes('sk-secret'))
    const empty = { ...CLAUDE, env: {} }
    assert.deepEqual(
      hostAgentChoice('acp:claude', { remoteAgentsOn: true, agent: agents(empty) }),
      {
        agent: CLAUDE,
      },
    )
  })
})
