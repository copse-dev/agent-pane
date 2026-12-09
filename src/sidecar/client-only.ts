/**
 * The sidecar runs main as a client of the turn host only: it never runs a
 * turn itself (`docs/plans/desktop-shell-client.md`, step 1). Imported by the
 * entry point before main, so the mode holds from main's first line.
 */
import { enableClientOnly } from '../main/client-only.ts'
import { unsupportedPlatformRefusal } from './supported-platform.ts'

// Before main: a shell that does not start must not take the profile either.
const refusal = unsupportedPlatformRefusal(process.platform)
if (refusal !== null) {
  console.error(refusal)
  process.exit(1)
}

enableClientOnly()
