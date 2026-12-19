/**
 * The version of the line between the sidecar and the Tauri shell
 * (`./shell-link.ts`). A shell release that adds or changes a message bumps
 * it, along with `SHELL_RELEASE` in `scripts/tauri-shell.mts`. Version 1 is
 * the three window messages, which had no `hello`.
 *
 * Its own module, free of imports, so scripts run by plain Node can read it.
 */
export const SHELL_PROTOCOL_VERSION = 2
