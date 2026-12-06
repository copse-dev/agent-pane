// Main-process accessors for the user's OpenAI-compatible "extra" providers.
// The editable layer (preset overrides + user customs) is persisted under the
// `extraProviders` setting; the effective list is that merged with the shipped
// presets via `resolveExtraProviders`. Consumers (provider-selection,
// resolve-context-window, validate-api-key, IPC) read fresh each call so a
// provider added mid-session is picked up without a restart.

import {
  resolveExtraProviders,
  BUILTIN_EXTRA_PROVIDER_SLUGS,
  type ExtraProvider,
  type StoredExtraProvider,
} from '@copse/llm/extra-providers.ts'
import { CLASSIFIER_CREDENTIAL_PREFIX } from '@copse/llm/classifiers/presets.ts'
import { COPSE_MACHINES_KEY_PREFIX } from '@shared/copse-machines.ts'
import { providerSlugFromBaseUrl, uniqueProviderSlug } from '@copse/llm/provider-slug.ts'
import { validateCredentialBaseUrl } from '@copse/llm/credential-url.ts'
import { getSetting, updateSetting, deleteApiKey, resolveApiKey } from '../storage/settings.ts'
import { ensureProviderHostApproved } from './approved-provider-hosts.ts'
import { fetchHuggingFaceModels } from './huggingface-models.ts'
import { firstNonEmptyString } from '@shared/unknown-value.ts'

/** Built-in slug of the Hugging Face Inference Providers provider. */
export const HUGGINGFACE_SLUG = 'huggingface'

function storedProviders(): StoredExtraProvider[] {
  const raw = getSetting<StoredExtraProvider[]>('extraProviders', [])
  return Array.isArray(raw) ? raw : []
}

/** The effective provider list: shipped presets merged with stored overrides/customs. */
export function getResolvedExtraProviders(): ExtraProvider[] {
  return resolveExtraProviders(storedProviders())
}

/** Find one resolved provider by slug, or null. */
export function getResolvedExtraProvider(slug: string): ExtraProvider | null {
  return getResolvedExtraProviders().find((p) => p.id === slug) ?? null
}

/**
 * Persist (insert or replace) one provider record. A built-in slug is an
 * override; any other slug is a user custom. Returns the resolved list so the
 * caller can hand it straight back to the renderer.
 *
 * Slug handling encodes the "frozen slug" rule:
 *   - An explicit slug (an edit, or a user-typed one) is used verbatim, so it
 *     replaces the matching record and never drifts when the URL changes.
 *   - A blank slug (a fresh add) is derived from the base URL and disambiguated
 *     against reserved built-ins and existing customs, so two providers on the
 *     same host stay distinct instead of clobbering each other.
 */
export async function saveExtraProvider(
  record: Omit<StoredExtraProvider, 'slug'> & { slug?: string },
): Promise<ExtraProvider[]> {
  const givenSlug = (record.slug ?? '').trim()
  if (givenSlug.startsWith(CLASSIFIER_CREDENTIAL_PREFIX)) {
    throw new Error(
      `The ${CLASSIFIER_CREDENTIAL_PREFIX} provider prefix is reserved for classifier credentials.`,
    )
  }
  if (givenSlug.startsWith(COPSE_MACHINES_KEY_PREFIX)) {
    throw new Error(
      `The ${COPSE_MACHINES_KEY_PREFIX} provider prefix is reserved for Copse machines.`,
    )
  }

  // Custom (non-builtin) providers: approve the host before it is ever persisted
  // so a disallowed baseUrl cannot land in settings (issue #438). Built-in
  // overrides ignore baseUrl via mergeBuiltin, so they skip this gate.
  // A blank slug is always custom: uniqueProviderSlug disambiguates it from all
  // reserved built-ins once the latest stored list is available below.
  const isBuiltin = givenSlug !== '' && BUILTIN_EXTRA_PROVIDER_SLUGS.includes(givenSlug)
  const baseUrl = record.baseUrl?.trim()
  if (!isBuiltin && baseUrl) {
    validateCredentialBaseUrl(baseUrl, 'Provider base URL')
    await ensureProviderHostApproved(baseUrl)
  }

  const list = await updateSetting<StoredExtraProvider[]>('extraProviders', [], (raw) => {
    const current = Array.isArray(raw) ? raw : []
    const suggested = providerSlugFromBaseUrl(record.baseUrl ?? '')
    const slug = givenSlug
      ? givenSlug
      : uniqueProviderSlug(
          suggested.startsWith(CLASSIFIER_CREDENTIAL_PREFIX) ||
            suggested.startsWith(COPSE_MACHINES_KEY_PREFIX)
            ? `provider-${suggested}`
            : suggested,
          current.map((provider) => provider.slug),
        )
    const next: StoredExtraProvider = { ...record, slug }
    const index = current.findIndex((provider) => provider.slug === slug)
    return index >= 0
      ? current.map((provider) => (provider.slug === slug ? next : provider))
      : [...current, next]
  })
  return resolveExtraProviders(list)
}

/**
 * Remove a provider. For a user custom this drops the record and its stored key.
 * For a built-in this drops the override (reverting it to the shipped defaults)
 * but leaves the key in place. Returns the resolved list.
 */
/**
 * Fetch the Hugging Face router catalogue with the stored (or env) HF token and
 * persist the resolved, priced, provider-pinned models onto the `huggingface`
 * provider. Called automatically when the HF token is saved, and on demand from
 * the Settings "Fetch models" action. A blank token or failed fetch leaves the
 * stored models untouched and reports the error.
 */
export async function refreshHuggingFaceModels(
  apiKey?: string,
): Promise<{ ok: boolean; count: number; error?: string }> {
  const key = firstNonEmptyString(apiKey?.trim(), resolveApiKey(HUGGINGFACE_SLUG)) ?? ''
  const res = await fetchHuggingFaceModels(key)
  if (!res.ok) return { ok: false, count: 0, ...(res.error ? { error: res.error } : {}) }
  await saveExtraProvider({ slug: HUGGINGFACE_SLUG, models: res.models })
  return { ok: true, count: res.models.length }
}

export async function deleteExtraProvider(slug: string): Promise<ExtraProvider[]> {
  // A generic chat-provider deletion must not clear a classifier's credential.
  // Existing records from before namespace reservation remain removable.
  if (
    slug.startsWith(CLASSIFIER_CREDENTIAL_PREFIX) &&
    !storedProviders().some((provider) => provider.slug === slug)
  ) {
    throw new Error('Classifier credentials must be removed through their classifier profile.')
  }
  if (slug.startsWith(COPSE_MACHINES_KEY_PREFIX)) {
    throw new Error('Copse machine credentials are removed in Settings → Machines.')
  }
  const list = await updateSetting<StoredExtraProvider[]>('extraProviders', [], (raw) =>
    (Array.isArray(raw) ? raw : []).filter((provider) => provider.slug !== slug),
  )
  // Dropping the stored key follows the write rather than sharing its critical
  // section: it touches the keychain, not settings, and a repeated delete of the
  // same slug is a no-op.
  if (!BUILTIN_EXTRA_PROVIDER_SLUGS.includes(slug)) deleteApiKey(slug)
  return resolveExtraProviders(list)
}
