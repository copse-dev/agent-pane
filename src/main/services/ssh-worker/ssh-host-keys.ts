/**
 * The keys an SSH host's turns take with them, so they carry on with the
 * laptop closed (`docs/plans/harness-worker-roadmap.md`, R3 step 4).
 *
 * Nothing goes unless the user opts the host in (decided 29 November 2026):
 * - "Keep running while this computer is closed" lets the host's turns take
 *   this computer's own keys, the simple route most people take;
 * - a key the user made at the provider for that host alone is the safer,
 *   advanced route: it can be revoked without touching any other machine, and
 *   a host that leaks it leaks only it. Where one is saved it is used instead.
 *
 * Host keys are kept encrypted by the OS keyring here, as SSH logins are, and
 * never written in plain text. Both kinds are tied to the address the host had
 * when the user chose them. A turn on the host takes the keys for its models in
 * memory, for that turn only (`host-inference-relay.ts`).
 */
import { isRecord } from '@shared/unknown-value.ts'
import { getSecretCipher, isSecretEncryptionAvailable } from '../storage/secret-cipher.ts'
import { lazyPersistentStore } from '../storage/persistent-store.ts'
import { apiKeyForDescription, describeProvider } from '../providers/provider-selection.ts'
import { providerNeedsKey, type ProviderDescription } from '../providers/provider-description.ts'
import {
  LEASED_ROUTES_MAX,
  leasedRouteSchema,
  type HostKeyLease,
  type LeasedRoute,
} from '../turn-host/turn-host-protocol.ts'
import { findConfiguredSshHost } from '../ssh-workspace/hosts.ts'
import type { SshWorkspaceHost } from '@shared/types/ssh-workspace.ts'

const store = lazyPersistentStore({ name: 'ssh-host-keys' })
const HOSTS_KEY = 'hosts'
/** Hosts whose turns may take this computer's own keys, by the address they were opted in at. */
const OWN_KEYS_KEY = 'ownKeyHosts'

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
export function destinationOf(hostId: string): string | null {
  const host = findConfiguredSshHost(hostId)
  return host === undefined ? null : addressOf(host)
}

function addressOf(host: Pick<SshWorkspaceHost, 'host' | 'user' | 'port'>): string {
  return JSON.stringify([host.host.trim(), host.user ?? '', host.port ?? 22])
}

/**
 * Whether a live connection still goes where the host is saved to point. One
 * opened before the host was edited reaches the old machine, which the keys
 * were never given to, so no key goes over it.
 */
export function sshConnectionReachesSavedHost(
  hostId: string,
  connected: Pick<SshWorkspaceHost, 'host' | 'user' | 'port'>,
): boolean {
  const saved = destinationOf(hostId)
  return saved !== null && saved === addressOf(connected)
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

function readOwnKeyHosts(): Map<string, string> {
  const raw = store.get(OWN_KEYS_KEY)
  const hosts = new Map<string, string>()
  if (!isRecord(raw)) return hosts
  for (const [hostId, to] of Object.entries(raw)) if (typeof to === 'string') hosts.set(hostId, to)
  return hosts
}

function writeOwnKeyHosts(hosts: Map<string, string>): void {
  if (hosts.size === 0) store.delete(OWN_KEYS_KEY)
  else store.set(OWN_KEYS_KEY, Object.fromEntries(hosts))
}

/** Whether this host's turns may take this computer's own keys: opted in, at its address now. */
export function sshHostUsesOwnKeys(hostId: string): boolean {
  const to = destinationOf(hostId)
  return to !== null && readOwnKeyHosts().get(hostId) === to
}

/**
 * Opt a host in to, or out of, taking this computer's own keys; false for a
 * host not configured, or, given `expectedTo`, one that no longer points
 * there (moved while the user was asked about the old address).
 */
export function setSshHostUsesOwnKeys(hostId: string, on: boolean, expectedTo?: string): boolean {
  const hosts = readOwnKeyHosts()
  if (on) {
    const to = destinationOf(hostId)
    if (to === null || (expectedTo !== undefined && to !== expectedTo)) return false
    hosts.set(hostId, to)
  } else {
    hosts.delete(hostId)
  }
  writeOwnKeyHosts(hosts)
  return true
}

/** Whether a turn on this host may take any key at all. */
export function sshHostHasKeys(hostId: string): boolean {
  return sshHostUsesOwnKeys(hostId) || sshHostKeyProviders(hostId).length > 0
}

/** Forget every key a host was given, and its opt-in, as when the host is removed. */
export function forgetSshHostKeys(hostId: string): void {
  const hosts = readHosts()
  if (hosts.delete(hostId)) writeHosts(hosts)
  const own = readOwnKeyHosts()
  if (own.delete(hostId)) writeOwnKeyHosts(own)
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
 * The key a turn on this host takes for a provider: the one made for the host
 * when there is one, else this computer's own when the host is opted in to it.
 * A host key that is saved but cannot be read (the keyring locked) sends
 * nothing for that provider, never this computer's key in its place.
 */
function hostOrOwnKey(hostId: string, description: ProviderDescription): string | null {
  if (currentKeys(hostId).has(description.apiKeySlug)) {
    return sshHostKey(hostId, description.apiKeySlug)
  }
  return sshHostUsesOwnKeys(hostId) ? apiKeyForDescription(description) : null
}

/**
 * The keys a turn on this host takes for these models, with each provider
 * resolved here. None when it has none, so the turn's calls all come back to
 * the app.
 *
 * Given `over`, the address of the connection the turn goes out on, a key is
 * read only while the host is still saved at that address, checked at each
 * read: resolving a model waits, and the host may be edited meanwhile.
 */
export async function sshHostKeyLease(
  hostId: string,
  models: readonly string[],
  expiresAt: number,
  resolve: (model: string) => Promise<ProviderDescription> = describeProvider,
  keyFor: (hostId: string, description: ProviderDescription) => string | null = hostOrOwnKey,
  over?: Pick<SshWorkspaceHost, 'host' | 'user' | 'port'>,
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
    if (over !== undefined && !sshConnectionReachesSavedHost(hostId, over)) return undefined
    const apiKey = keyFor(hostId, description)
    if (apiKey === null) continue
    // One the host's dispatch check would refuse would leave the turn unsent.
    const route = leasedRouteSchema.safeParse({ model, description, apiKey })
    if (route.success && routes.length < LEASED_ROUTES_MAX)
      routes.push({ model, description, apiKey })
  }
  return routes.length === 0 ? undefined : { expiresAt, routes }
}
