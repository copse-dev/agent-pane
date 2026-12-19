import { z } from 'zod'
import { memberOf } from '@shared/member-of.ts'
import { isChatGptPlanModel } from '@copse/llm/chatgpt-plan.ts'
import { isAcpModel } from '@shared/acp.ts'
import { isRemoteAgentModel } from '@shared/remote-agent.ts'
import { parsePluginModelSelection } from '@shared/plugin-model.ts'
import { displayModelLabel } from '@shared/model-display.ts'

/**
 * What a harness worker says it can run, in its `hello`
 * (`docs/plans/harness-worker-roadmap.md`, R2).
 *
 * A worker is any process that runs turns or runs for the app: the resident
 * turn host today, the container run host, and later a worker on an SSH host
 * or a cloud machine. Each says what it can do when a client connects, and the
 * client sends a worker only what the worker said it can run, so a turn never
 * starts somewhere it would quietly lose a tool, a sign-in or its sandbox.
 *
 * Every field is a plain yes or no that a worker on another machine can answer
 * about itself. A field a worker leaves out counts as no.
 */

/** The jobs a worker takes: turns of a thread, or one container run. */
export const WORKER_ROLES = ['turns', 'container-run'] as const
export type WorkerRole = (typeof WORKER_ROLES)[number]

export interface WorkerCapabilities {
  roles: WorkerRole[]
  /** Kinds of model the worker can run a turn on, beyond Copse's own loop. */
  models: {
    /** A ChatGPT-plan sign-in, whose refreshed tokens the worker can save. */
    chatgptPlan: boolean
    /** An external coding agent over ACP, hosted by the worker. */
    externalAgents: boolean
    /** A remote agent the worker connects to. */
    remoteAgents: boolean
  }
  /** Plugins whose tools and models run in a runtime of their own. */
  pluginRuntimes: boolean
  /**
   * Whether project commands run confined there: by the OS sandbox, or for a
   * container run, inside the container.
   */
  sandbox: boolean
  /**
   * Whether a turn there has the agent's built-in browser (`browser_*` tools),
   * which needs a browser engine the worker can drive. A worker that leaves it
   * out has none.
   */
  browserTools: boolean
}

const knownRole = memberOf(WORKER_ROLES)

export const workerCapabilitiesSchema = z.object({
  // A role this end does not know yet (a newer worker's) counts as nothing, so
  // the hello it came in still reads.
  roles: z
    .array(z.string().max(64))
    .max(16)
    .meta({ description: `Known roles: ${WORKER_ROLES.join(', ')}. A reader ignores others.` })
    .transform((roles) => roles.filter(knownRole))
    .pipe(z.array(z.enum(WORKER_ROLES))),
  models: z.object({
    chatgptPlan: z.boolean(),
    externalAgents: z.boolean(),
    remoteAgents: z.boolean(),
  }),
  pluginRuntimes: z.boolean(),
  sandbox: z.boolean(),
  // Added after the first workers shipped: one that does not say has none.
  browserTools: z.boolean().default(false),
})

/** A worker that said nothing about itself: it can run nothing. */
export const NO_CAPABILITIES: WorkerCapabilities = {
  roles: [],
  models: { chatgptPlan: false, externalAgents: false, remoteAgents: false },
  pluginRuntimes: false,
  sandbox: false,
  browserTools: false,
}

/** What one turn needs of the worker that runs it, as the app sees the thread. */
export interface TurnNeeds {
  /** The model the turn runs on, when the app knows it. */
  model: string | undefined
  /** Plugins with their own runtime are on in the app, so the turn may call them. */
  pluginRuntimes: boolean
  /** The app confines project commands, so the worker must too. */
  sandbox: boolean
  /** The agent's built-in browser is on, so the turn may call it. */
  browserTools: boolean
}

/**
 * Why a worker cannot run this turn, in words for the log, or null when it can.
 * The app runs a turn it gets a reason for itself, as for a refused dispatch.
 */
export function turnCannotRunOn(capabilities: WorkerCapabilities, needs: TurnNeeds): string | null {
  if (!capabilities.roles.includes('turns')) return 'the worker does not run turns'
  const cannot = needs.model === undefined ? null : modelCannotRunOn(capabilities, needs.model)
  if (cannot !== null) return cannot
  if (needs.pluginRuntimes && !capabilities.pluginRuntimes)
    return 'a plugin with its own tools is on, and the worker runs no plugin runtimes'
  if (needs.sandbox && !capabilities.sandbox)
    return 'the app confines project commands, and the worker cannot'
  return null
}

/** Why a worker cannot run a turn on this model, in words for the log, or null when it can. */
export function modelCannotRunOn(capabilities: WorkerCapabilities, model: string): string | null {
  if (isChatGptPlanModel(model) && !capabilities.models.chatgptPlan)
    return 'its model signs in with ChatGPT, whose tokens the worker cannot save'
  if (isAcpModel(model) && !capabilities.models.externalAgents)
    return 'it runs on an external coding agent, which the worker does not host'
  if (isRemoteAgentModel(model) && !capabilities.models.remoteAgents)
    return 'it runs on a remote agent, which the worker does not connect to'
  if (parsePluginModelSelection(model) !== null && !capabilities.pluginRuntimes)
    return "its model is a plugin's, and the worker runs no plugin runtimes"
  return null
}

/**
 * Why a client that never runs a turn itself must refuse this one, in plain
 * words for the window, or null when the worker can run it
 * (`docs/plans/desktop-shell-client.md`, decision 2). It reads as the rest of
 * "This chat can't run from this window yet: …".
 */
export function turnRefusalInWindow(
  capabilities: WorkerCapabilities,
  needs: TurnNeeds,
): string | null {
  if (!capabilities.roles.includes('turns'))
    return 'the background process that runs chats does not take them'
  const model = needs.model
  if (model !== undefined) {
    // The model as the picker names it, not its selection id.
    const name = displayModelLabel(model)
    if (isChatGptPlanModel(model) && !capabilities.models.chatgptPlan)
      return `its model, ${name}, signs in with ChatGPT, which only the Copse app does for now`
    if (isAcpModel(model) && !capabilities.models.externalAgents)
      return `its model, ${name}, is an external coding agent, which the background process does not run`
    if (isRemoteAgentModel(model) && !capabilities.models.remoteAgents)
      return `its model, ${name}, is a remote agent, which the background process does not reach`
    if (parsePluginModelSelection(model) !== null && !capabilities.pluginRuntimes)
      return `its model, ${name}, comes from a plugin, which the background process does not run`
  }
  if (needs.pluginRuntimes && !capabilities.pluginRuntimes)
    return 'a plugin with its own tools is on, and the background process cannot run them'
  if (needs.sandbox && !capabilities.sandbox)
    return "Copse confines the agent's commands here, and the background process cannot"
  if (needs.browserTools && !capabilities.browserTools)
    return "the agent's browser is on (Settings, Permissions), and only the Copse app has it"
  return null
}
