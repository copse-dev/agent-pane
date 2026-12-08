import { isChatGptPlanModel } from '@copse/llm/chatgpt-plan.ts'
import { parsePluginModelSelection } from './plugin-model.ts'
import { isRemoteAgentModel } from './remote-agent.ts'

/**
 * Which threads may move to a Copse machine (`docs/plans/harness-worker-roadmap.md`,
 * R10). Main refuses a move by it; the thread menu greys "Move to machine…"
 * by the same rule, from what the window knows of the thread.
 */

/** What `whyThreadCannotMove` looks at: the thread's meta and its session files. */
export interface MovableThreadFacts {
  /** The thread's meta (or the window's copy of the thread), or null when there is no such thread. */
  meta: object | null
  /** The thread has an external agent session (`acp-session.json`, `acp-agent-config/`). */
  agentSession: boolean
  /** A container run holds the thread now. */
  containerRun: boolean
}

function hasValue(meta: object, field: string): boolean {
  const value: unknown = Reflect.get(meta, field)
  if (value === undefined || value === null) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Why a thread cannot move to a machine, or null when it can. Only a thread
 * with its own worktree moves: the project's shared folder is edited by its
 * other threads meanwhile. A session that does not travel with the history
 * (an external agent's, a cloud agent's, an imported one), a container run,
 * a side chat, an automation's thread and a queued prompt each keep it here.
 */
export function whyThreadCannotMove(facts: MovableThreadFacts): string | null {
  const { meta } = facts
  if (meta === null) return 'There is no such thread.'
  if (hasValue(meta, 'sideChat')) return 'A side chat stays with its thread.'
  if (hasValue(meta, 'automation')) return 'An automation’s thread stays on this computer.'
  if (
    facts.agentSession ||
    hasValue(meta, 'remoteAgentLink') ||
    hasValue(meta, 'cursorAgentIds') ||
    hasValue(meta, 'importedSession')
  )
    return 'This thread is tied to an agent session that cannot move with it.'
  if (facts.containerRun) return 'Wait for this thread’s container run to finish.'
  if (!hasValue(meta, 'worktree'))
    return 'Only a thread with its own worktree can move. Give it one first.'
  if (hasValue(meta, 'pendingMessages'))
    return 'This thread has queued prompts. Send or remove them first.'
  return null
}

/**
 * Why a thread on this model cannot run on a Copse machine, as far as the
 * model alone tells, or null: a ChatGPT plan's sign-in is saved only here,
 * and a plugin's model or a remote agent needs what only this computer runs.
 * Main also asks the machine's worker itself before a move.
 */
export function whyModelCannotMove(model: string | undefined): string | null {
  if (model === undefined || model === '') return null
  if (isChatGptPlanModel(model))
    return 'Its model signs in with a ChatGPT plan, which runs only on this computer. Pick another model first.'
  if (parsePluginModelSelection(model) !== null)
    return 'Its model comes from a plugin, which runs only on this computer. Pick another model first.'
  if (isRemoteAgentModel(model))
    return 'It runs on a remote agent, which a Copse machine does not connect to.'
  return null
}
