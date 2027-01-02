/**
 * The Mobile Companion listener the turn host runs while the app is closed
 * (`docs/plans/harness-worker-roadmap.md`, R7 step 1). It serves the address,
 * devices and certificates the app saved, under the trusted name too when the
 * profile has one, and refuses every new pairing: approving a phone needs the
 * desktop. Nothing here may import `electron`.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { copseDataRoot } from '../storage/copse-paths.ts'
import type { PublicIdentity } from '../remote-names/names-service.ts'
import { NamesStore } from '../remote-names/names-store.ts'
import { HostRemoteChat, type HostRemoteChatDependencies } from './host-remote-chat.ts'
import { MobileDevices } from './mobile-devices.ts'
import { MobilePreference } from './mobile-preference.ts'
import {
  mobileLanAddresses,
  startMobileServer,
  type MobileLanAddress,
  type MobileServer,
} from './mobile-server.ts'

/** Whether the user has Mobile Companion turned on, read fresh from the profile. */
export function mobileCompanionEnabled(dataRoot: string = copseDataRoot()): boolean {
  try {
    return new MobilePreference(join(dataRoot, 'lan')).current().enabled
  } catch {
    return false
  }
}

/**
 * The trusted name's certificate as the app last saved it. The TLS key is
 * kept on disk beside the record; the sealed device key, which only the relay
 * needs, is never opened here.
 */
async function savedIdentity(
  store: NamesStore,
  now: () => number,
): Promise<(() => PublicIdentity | null) | null> {
  const record = await store.read().catch(() => null)
  const registration = record?.registration
  if (!record || !registration) return null
  const certificate = await store.readCertificate(record.certificate)
  if (!certificate) return null
  const identity: PublicIdentity = {
    hostname: registration.lan,
    web: registration.web,
    key: certificate.keyPem,
    cert: certificate.chainPem,
  }
  return () => (certificate.notAfterMs > now() ? identity : null)
}

/** Why there is nothing to serve, for the host's log. */
export class NothingToServe extends Error {}

/**
 * Start the listener on the saved address. Throws `NothingToServe` when
 * Mobile Companion is off or that address is gone (the app picks another when
 * it next opens).
 */
export async function startHostMobileServer(
  options: {
    /** The profile's data root; tests pass a temporary one. */
    dataRoot?: string
    addresses?: () => MobileLanAddress[]
    start?: typeof startMobileServer
    now?: () => number
    /** The host's stores, for the shared chat it publishes (R9 step 1); none publishes nothing. */
    remoteChat?: HostRemoteChatDependencies
  } = {},
): Promise<MobileServer> {
  const dataRoot = options.dataRoot ?? copseDataRoot()
  const lan = join(dataRoot, 'lan')
  const choice = new MobilePreference(lan).current()
  if (!choice.enabled) throw new NothingToServe('Mobile Companion is off')
  const address = choice.address
  if (
    address === undefined ||
    !(options.addresses ?? mobileLanAddresses)().some((candidate) => candidate.address === address)
  ) {
    throw new NothingToServe('its saved network address is not available')
  }
  // The root the paired phones trust. Serving would mint a new one in its
  // place, which no phone trusts, with nobody at the desktop to pair again.
  if (!existsSync(join(lan, 'ca.crt')) || !existsSync(join(lan, 'ca.key'))) {
    throw new NothingToServe('the certificate paired phones trust is missing')
  }
  const identity = await savedIdentity(
    new NamesStore(() => null, join(dataRoot, 'names')),
    options.now ?? Date.now,
  )
  const chat = options.remoteChat ? new HostRemoteChat(options.remoteChat) : null
  try {
    const server = await (options.start ?? startMobileServer)({
      address,
      devices: new MobileDevices(lan),
      // A new phone needs the desktop to approve it.
      approvePair: () => Promise.resolve(null),
      ...(identity ? { publicIdentity: identity } : {}),
      // The relay is the app's; nothing reaches this listener through copse.me.
      shellFraming: () => false,
      ...(chat ? { remote: chat.remote } : {}),
      onStop: () => chat?.close(),
    })
    chat?.start()
    return server
  } catch (error) {
    chat?.close()
    throw error
  }
}
