import { nativeConfirmationPages } from './native-confirmation-pages.ts'

/** Main-owned trust copy: project-controlled values must remain visibly escaped. */
export function workspaceTrustDetail(
  root: string,
  configs: unknown,
  hooks: readonly { event: string; command: string }[],
  sandboxEnabled: boolean,
): string {
  const safeJson = (value: unknown): string =>
    JSON.stringify(value).replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
      (char) =>
        char
          .split('')
          .map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'))
          .join(''),
    )
  return [
    `Folder: ${safeJson(root)}`,
    'Trust only folders you know. Copse will use project instructions and allow project hooks and MCP servers to run.',
    sandboxEnabled
      ? 'Eligible sandboxed commands can be approved automatically according to your permissions.'
      : "Project configuration can run commands with your account's access. Without an active sandbox, project hooks run with your account's filesystem and network access.",
    ...hooks.map(
      ({ event, command }) => `Hook outside the sandbox (${safeJson(event)}): ${safeJson(command)}`,
    ),
    `MCP configuration: ${safeJson(configs)}`,
  ].join('\n')
}

/** Refuse oversized trust decisions before opening any native review page. */
export function reviewableWorkspaceTrustDetail(
  root: string,
  configs: unknown,
  hooks: readonly { event: string; command: string }[],
  sandboxEnabled: boolean,
): string | null {
  const detail = workspaceTrustDetail(root, configs, hooks, sandboxEnabled)
  return nativeConfirmationPages(detail).length <= 3 ? detail : null
}
