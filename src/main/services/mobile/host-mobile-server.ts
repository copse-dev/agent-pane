/**
 * The Mobile Companion listener the turn host runs while the app is closed
 * (`docs/plans/harness-worker-roadmap.md`, R7 step 1). It serves the address,
 * devices and certificates the app saved, under the trusted name too when the
 * profile has one, and refuses every new pairing: approving a phone needs the
 * desktop. Nothing here may import `electron`.
 */

import type { PublicIdentity } from '../remote-names/names-service.ts'
import { NamesStore } from '../remote-names/names-store.ts'
import { MobileDevices } from './mobile-devices.ts'
import { MobilePreference } from './mobile-preference.ts'
import { mobileLanAddresses, startMobileServer, type MobileServer } from './mobile-server.ts'

/** Whether the user has Mobile Companion turned on, read fresh from the profile. */
export function mobileCompanionEnabled(): boolean {
  try {
    return new MobilePreference().current().enabled
  } catch {
    return false
  }
}

/**
 * The trusted name's certificate as the app last saved it. The TLS key is
 * kept on disk beside the record; the sealed device key, which only the relay
 * needs, is never opened here.
 */
async function savedIdentity(store: NamesStore): Promise<(() => PublicIdentity | null) | null> {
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
  return () => (certificate.notAfterMs > Date.now() ? identity : null)
}

/**
 * Start the listener on the saved address, or null when Mobile Companion is
 * off or that address is gone (the app picks another when it next opens).
 */
export async function startHostMobileServer(options: {
  log: (line: string) => void
  assetsDir?: string
}): Promise<MobileServer | null> {
  const choice = new MobilePreference().current()
  if (!choice.enabled) return null
  const address = choice.address
  if (
    address === undefined ||
    !mobileLanAddresses().some((candidate) => candidate.address === address)
  ) {
    options.log('Mobile Companion: its saved network address is not available')
    return null
  }
  const identity = await savedIdentity(new NamesStore(() => null))
  return startMobileServer({
    address,
    devices: new MobileDevices(),
    // A new phone needs the desktop to approve it.
    approvePair: () => Promise.resolve(null),
    ...(identity ? { publicIdentity: identity } : {}),
    // The relay is the app's; nothing reaches this listener through copse.me.
    shellFraming: () => false,
    ...(options.assetsDir ? { assetsDir: options.assetsDir } : {}),
  })
}
