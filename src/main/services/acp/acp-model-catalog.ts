import { isDeepStrictEqual } from 'node:util'
import { canonicalAcpAgentId, KNOWN_ACP_AGENTS } from '@shared/acp-known-agents.ts'
import type { AcpAgentConfig, AcpAgentProbe } from '@shared/types/acp.ts'
import { updateSetting } from '../storage/settings.ts'

/** User-started local sessions can report these catalogs without another launch. */
export function isAcpCatalogAgent(agent: AcpAgentConfig): boolean {
  const id = canonicalAcpAgentId(agent.id)
  return agent.enabled && (id === 'claude-acp' || id === 'codex-acp')
}

/** Never infer permission to launch a custom runner from a reused preset ID. */
export function isManagedAcpCatalogAgent(agent: AcpAgentConfig): boolean {
  if (!isAcpCatalogAgent(agent)) return false
  const id = canonicalAcpAgentId(agent.id)
  const known = KNOWN_ACP_AGENTS.find((preset) => preset.id === id)
  return Boolean(
    known &&
    agent.command === known.command &&
    isDeepStrictEqual(agent.args ?? [], known.args) &&
    !Object.keys(agent.env ?? {}).length &&
    agent.sandbox === undefined,
  )
}

// At most one observation per supported provider, scoped to the actual launch
// configuration. A static model saved in settings does not prove an adapter
// supports model selection (some don't report any model at all).
const liveCatalogs = new Map<
  string,
  { agent: AcpAgentConfig; choices: readonly string[]; observedAt: number }
>()

function sameLaunch(candidate: AcpAgentConfig, agent: AcpAgentConfig): boolean {
  return (
    canonicalAcpAgentId(candidate.id) === canonicalAcpAgentId(agent.id) &&
    candidate.enabled &&
    candidate.command === agent.command &&
    isDeepStrictEqual(candidate.args ?? [], agent.args ?? []) &&
    isDeepStrictEqual(candidate.env ?? {}, agent.env ?? {}) &&
    isDeepStrictEqual(candidate.sandbox, agent.sandbox)
  )
}

export function recordAcpLiveCatalog(
  agent: AcpAgentConfig,
  choices: readonly string[],
  observedAt: number,
): void {
  if (!isAcpCatalogAgent(agent) || !choices.length) return
  const id = canonicalAcpAgentId(agent.id)
  if ((liveCatalogs.get(id)?.observedAt ?? -1) >= observedAt) return
  liveCatalogs.set(id, { agent, choices, observedAt })
}

export function hasAcpLiveCatalogModel(agent: AcpAgentConfig, model: string): boolean {
  const saved = liveCatalogs.get(canonicalAcpAgentId(agent.id))
  return !!saved && sameLaunch(saved.agent, agent) && saved.choices.includes(model)
}

/**
 * Update catalog evidence only, never an agent's chosen model or auth status.
 * The observation ordered by its source time (session opened / probe started)
 * prevents an older session or a slow background probe clobbering newer data.
 * Recheck eligibility inside the serialized settings write; disabling or changing
 * the runner while work is in flight must not attach a result to the new config.
 */
export async function rememberAcpCatalog(
  agent: AcpAgentConfig,
  selectors: AcpAgentProbe,
  observedAt: number,
): Promise<boolean> {
  const models = selectors.models?.choices
  // Incomplete handshakes and empty/missing catalogs aren't authoritative.
  if (!isAcpCatalogAgent(agent) || !models?.length) return false
  let applied = false
  await updateSetting<AcpAgentConfig[]>('registeredAcpAgents', [], (current) =>
    current.map((candidate) => {
      if (!sameLaunch(candidate, agent) || (candidate.modelsProbedAt ?? -1) >= observedAt)
        return candidate
      applied = true
      return {
        ...candidate,
        availableModels: models,
        ...(selectors.modes?.choices.length
          ? { availablePermissionModes: selectors.modes.choices }
          : {}),
        ...(selectors.configOptions?.length
          ? { availableConfigOptions: selectors.configOptions }
          : {}),
        modelsProbedAt: observedAt,
      }
    }),
  )
  return applied
}
