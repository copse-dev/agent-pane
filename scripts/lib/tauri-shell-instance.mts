import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { copseUserDataDir } from '@copse/store-kit/copse-paths.ts'

/**
 * The shell's `TAURI_SHELL_INSTANCE_ID` for the profile `env` names.
 *
 * The shell forwards a second launch to the first only between launches with
 * the same id (its single-instance plugin), and one published shell binary
 * hosts any app and profile, so the launcher keys it by profile. Two launches
 * on one profile then meet in the first window, as a second Electron launch
 * does, while launches on two profiles (an e2e run beside the daily app) stay
 * apart. The sidecar's profile lock still refuses a second client on its own.
 *
 * The id becomes a D-Bus name on Linux, which the shell validates: dot-separated
 * elements, each starting with a letter, 64 characters at most. The profile's
 * path is hashed rather than spelt out, so it fits and says nothing about the
 * user's directory layout on the session bus.
 */
export function shellInstanceId(env: NodeJS.ProcessEnv = process.env): string {
  const profile = resolve(copseUserDataDir(env))
  const digest = createHash('sha256').update(profile).digest('hex').slice(0, 16)
  return `dev.copse.shell.p${digest}`
}
