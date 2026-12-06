/**
 * Whether this process is Copse's worker on an SSH host
 * (`docs/plans/harness-worker-roadmap.md`, R4 step 2). A coding agent it runs
 * is on that host, as one the app starts there over SSH is
 * (`docs/plans/acp-over-ssh.md`), and is gated as one: never seatbelted, no
 * native-tool bridge, no grants kept for this computer, its own config dir.
 */

/** The host's name in prompts; null outside a worker on an SSH host. */
let hostLabel: string | null = null

/** Set once by the worker on an SSH host at start. */
export function setSshHostWorker(label: string | null): void {
  hostLabel = label
}

/** The host's name when this process is a worker on an SSH host; else null. */
export function sshHostWorkerLabel(): string | null {
  return hostLabel
}
