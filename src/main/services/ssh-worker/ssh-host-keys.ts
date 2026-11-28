/**
 * Provider keys the user gave one SSH host, so its turns carry on with the
 * laptop closed (`docs/plans/harness-worker-roadmap.md`, R3 step 4).
 *
 * Each is a key the user made for that host alone, never their main key: it
 * can be revoked at the provider without touching any other machine, and a
 * host that leaks it leaks only it (decided 28 November 2026). The keys are
 * kept encrypted by the OS keyring here, as SSH logins are, and are never
 * written in plain text. A turn on the host takes the keys for its models in
 * memory, for that turn only (`host-inference-relay.ts`).
 */
import { isRecord } from '@shared/unknown-value.ts'
import { getSecretCipher, isSecretEncryptionAvailable } from '../storage/secret-cipher.ts'
import { lazyPersistentStore } from '../storage/persistent-store.ts'
import { describeProvider } from '../providers/provider-selection.ts'
import { providerNeedsKey, type ProviderDescription } from '../providers/provider-description.ts'
import {
  LEASED_ROUTES_MAX,
  leasedRouteSchema,
  type HostKeyLease,
  type LeasedRoute,
} from '../turn-host/turn-host-protocol.ts'
import { findConfiguredSshHost } from '../ssh-workspace/hosts.ts'

const store = lazyPersistentStore({ name: 'ssh-host-keys' })
const HOSTS_KEY = 'hosts'

/** A key as kept: encrypted, with the machine it was given to. */
interface StoredKey {
  enc: string
  /** The host's address when the key was saved (`destinationOf`). */
  to: string
}

/**
 * The machine a host entry points at. A key is leased only while its host
 * still points where it did when the key was saved, so editing the address,
 * or a new host that reuses a removed one's id, never hands it on.
 */
function destinationOf(hostId: string): string | null {
  const host = findConfiguredSshHost(hostId)
  if (host === undefined) return null
  return JSON.stringify([host.host.trim(), host.user ?? '', host.port ?? 22])
}

/** Each host's encrypted keys, by the provider they are for. */
function readHosts(): Map<string, Map<string, StoredKey>> {
  const raw = store.get(HOSTS_KEY)
  const hosts = new Map<string, Map<string, StoredKey>>()
  if (!isRecord(raw)) return hosts
  for (const [hostId, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    const keys = new Map<string, StoredKey>()
    for (const [provider, record] of Object.entries(value))
      if (
        isRecord(record) &&
        record['v'] === 1 &&
        typeof record['enc'] === 'string' &&
        typeof record['to'] === 'string'
      )
        keys.set(provider, { enc: record['enc'], to: record['to'] })
    if (keys.size > 0) hosts.set(hostId, keys)
  }
  return hosts
}

function writeHosts(hosts: Map<string, Map<string, StoredKey>>): void {
  if (hosts.size === 0) {
    store.delete(HOSTS_KEY)
    return
  }
  store.set(
    HOSTS_KEY,
    Object.fromEntries(
      [...hosts].map(([hostId, keys]) => [
        hostId,
        Object.fromEntries(
          [...keys].map(([provider, { enc, to }]) => [provider, { v: 1, enc, to }]),
        ),
      ]),
    ),
  )
}

/** The keys a host may use now: those saved while it pointed where it does. */
function currentKeys(hostId: string): Map<string, string> {
  const to = destinationOf(hostId)
  const current = new Map<string, string>()
  if (to === null) return current
  for (const [provider, key] of readHosts().get(hostId) ?? [])
    if (key.to === to) current.set(provider, key.enc)
  return current
}

/** The providers a host has a key for; no key leaves the main process. */
export function sshHostKeyProviders(hostId: string): string[] {
  return [...currentKeys(hostId).keys()]
}

/**
 * Keep `key` for `provider` on this host, or forget it when empty. False when
 * the OS keyring is not there to encrypt it, or the host is not configured:
 * nothing is stored then.
 */
export function setSshHostKey(hostId: string, provider: string, key: string): boolean {
  const hosts = readHosts()
  const keys = hosts.get(hostId) ?? new Map<string, StoredKey>()
  const trimmed = key.trim()
  if (trimmed === '') {
    keys.delete(provider)
  } else {
    const to = destinationOf(hostId)
    const cipher = getSecretCipher()
    if (to === null || cipher === null || !isSecretEncryptionAvailable()) return false
    let enc: string
    try {
      enc = cipher.encryptString(trimmed).toString('base64')
    } catch {
      // A keyring that is there but locked or refused: nothing is stored.
      return false
    }
    keys.set(provider, { enc, to })
  }
  if (keys.size === 0) hosts.delete(hostId)
  else hosts.set(hostId, keys)
  writeHosts(hosts)
  return true
}

/** Forget every key a host was given, as when the host is removed. */
export function forgetSshHostKeys(hostId: string): void {
  const hosts = readHosts()
  if (!hosts.delete(hostId)) return
  writeHosts(hosts)
}

function sshHostKey(hostId: string, provider: string): string | null {
  const enc = currentKeys(hostId).get(provider)
  const cipher = getSecretCipher()
  if (enc === undefined || cipher === null) return null
  try {
    return cipher.decryptString(Buffer.from(enc, 'base64'))
  } catch {
    return null
  }
}

/**
 * The keys a turn on this host takes for these models: each one this host has
 * a key for, with the provider resolved here. None when it has none, so the
 * turn's calls all come back to the app.
 */
export async function sshHostKeyLease(
  hostId: string,
  models: readonly string[],
  expiresAt: number,
  resolve: (model: string) => Promise<ProviderDescription> = describeProvider,
  keyFor: (hostId: string, provider: string) => string | null = sshHostKey,
): Promise<HostKeyLease | undefined> {
  const routes: LeasedRoute[] = []
  for (const model of models) {
    let description: ProviderDescription
    try {
      description = await resolve(model)
    } catch {
      // A model the app cannot resolve, or one that is not a keyed provider
      // (a ChatGPT plan, an external agent): its calls come back to the app.
      continue
    }
    // A local server needs no key, and the host could not reach it anyway.
    if (!providerNeedsKey(description)) continue
    const apiKey = keyFor(hostId, description.apiKeySlug)
    if (apiKey === null) continue
    // One the host's dispatch check would refuse would leave the turn unsent.
    const route = leasedRouteSchema.safeParse({ model, description, apiKey })
    if (route.success && routes.length < LEASED_ROUTES_MAX)
      routes.push({ model, description, apiKey })
  }
  return routes.length === 0 ? undefined : { expiresAt, routes }
}
