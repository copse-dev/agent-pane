/**
 * The version the sidecar reports as the app's (`app.getVersion()`): the
 * build's own, so the turn host sees the same version from the desktop shell
 * as from an Electron app of the same commit, and neither retires a host the
 * other started (`docs/plans/desktop-shell-client.md`, G3). A bundle built
 * without one, as unit tests are, falls back to npm's.
 */
export function sidecarAppVersion(
  built: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (built !== undefined && built.length > 0) return built
  return env['npm_package_version'] ?? '0.0.0-sidecar'
}

/** The version this bundle was built with, when it was. */
export function builtSidecarVersion(): string | undefined {
  return typeof __COPSE_SIDECAR_VERSION__ === 'string' ? __COPSE_SIDECAR_VERSION__ : undefined
}
