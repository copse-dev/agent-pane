import { isAcpModel, parseAcpModel } from '@shared/acp.ts'
import type { AcpAgentConfig } from '@shared/types/acp.ts'

/**
 * Whether a turn of an SSH thread on a coding agent runs in Copse's worker on
 * the host, and with what (`docs/plans/harness-worker-roadmap.md`, R4 step 2).
 *
 * There the agent is the worker's own process: it signs in on the host, and
 * the worker finds or installs it as the app does over SSH. It goes only with
 * the user's opt-in to agents on the remote machine, and without the agent's
 * configured environment: those variables can hold a token, and they reach a
 * host only after the consent the app asks for when it starts the agent there
 * itself. So an agent that has any stays in the app.
 */
export type HostAgentChoice = { agent: AcpAgentConfig } | { cannot: string }

export function hostAgentChoice(
  model: string,
  input: { remoteAgentsOn: boolean; agent: (id: string) => AcpAgentConfig | null },
): HostAgentChoice | null {
  if (!isAcpModel(model)) return null
  if (!input.remoteAgentsOn) return { cannot: 'coding agents on the remote machine are off' }
  const id = parseAcpModel(model)
  const agent = id === null ? null : input.agent(id)
  if (agent === null) return { cannot: 'the coding agent is not set up here' }
  if (agent.env !== undefined && Object.keys(agent.env).length > 0)
    return {
      cannot: `${agent.title}'s environment variables are given to a host only from this app, after you agree`,
    }
  const { env: _env, ...shared } = agent
  return { agent: shared }
}
