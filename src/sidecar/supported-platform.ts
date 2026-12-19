/**
 * The desktop shell does not start on Windows (`docs/plans/desktop-shell-client.md`,
 * step 3). One desktop client per profile rests on the profile's
 * `SingletonLock`, which Windows does not have: Electron holds a named mutex
 * there instead. Until a lock both clients take on Windows is built and
 * tested, the shell refuses to start rather than write the same stores as an
 * Electron app on the same profile.
 */
export function unsupportedPlatformRefusal(platform: NodeJS.Platform): string | null {
  return platform === 'win32'
    ? 'The Copse desktop shell does not run on Windows yet. Open the Copse app instead.'
    : null
}
