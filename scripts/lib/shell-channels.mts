// The channels a non-Electron shell's renderer may call over the WebSocket
// transport (`docs/plans/harness-worker-roadmap.md`, R9 step 3;
// `docs/plans/client-server-split.md` step 3).
//
// Under Electron the renderer reaches only what the preload exposes. Over the
// WebSocket any page script could open its own socket, so the sidecar must
// enforce the same surface or a renderer compromise would reach every
// registered ipcMain channel. The surface is the published API manifest
// (`schemas/api-protocol.manifest.json`, generated from `ApiClient` and the
// preload bindings) plus the few reviewed preload plumbing channels below.
// Test bridges and the protected-prompt window are on neither, so they stay
// closed. This is the desktop shell's transport only: the paired browser's
// `/api/remote/*` and `/api/action` keep their own reviewed server-side lists,
// and `docs/remote-client-capabilities.json`, which classifies channels,
// grants no transport anything.

import { readFileSync } from 'node:fs'
import { z } from 'zod'

export const API_MANIFEST_PATH = 'schemas/api-protocol.manifest.json'

const channelName = z.string().regex(/^[\w.-]+:[\w.:-]+$/)
const manifestSchema = z.object({
  channels: z.object({
    invoke: z.record(channelName, z.unknown()),
    send: z.record(channelName, z.unknown()),
  }),
})
/**
 * Preload channels outside `ApiClient` that the desktop renderer still calls.
 * Reviewed here, by hand: adding one widens what a page script in the shell
 * can reach.
 */
export const SHELL_PLUMBING = {
  invoke: ['remote:reply'],
  send: ['diagnostics:ipc-large-call', 'perf:record', 'plugins:browser-tab-ready'],
} as const satisfies Record<'invoke' | 'send', readonly string[]>

export interface ShellChannels {
  invoke: string[]
  send: string[]
}

/** Preload plumbing channels, by how the renderer calls them. */
export type ShellPlumbing = Readonly<Record<keyof ShellChannels, readonly string[]>>

/** The allowlist from the manifest's text and the plumbing; throws when either is wrong. */
export function shellChannelsFrom(
  manifestText: string,
  plumbing: ShellPlumbing = SHELL_PLUMBING,
): ShellChannels {
  const manifest = manifestSchema.parse(JSON.parse(manifestText))
  const merge = (kind: keyof ShellChannels): string[] => {
    const published = Object.keys(manifest.channels[kind])
    const extra = plumbing[kind].map((channel) => channelName.parse(channel))
    for (const channel of extra)
      if (published.includes(channel))
        throw new Error(
          `${kind} channel ${channel} is in the manifest; drop it from SHELL_PLUMBING`,
        )
    const all = new Set([...published, ...extra])
    if (all.size !== published.length + extra.length)
      throw new Error(`SHELL_PLUMBING lists a ${kind} channel twice`)
    return [...all].sort()
  }
  const channels = { invoke: merge('invoke'), send: merge('send') }
  // A near-empty manifest would leave the shell with a renderer that can do nothing.
  if (channels.invoke.length < 100)
    throw new Error(
      `only ${String(channels.invoke.length)} invoke channels: is the manifest whole?`,
    )
  return channels
}

export function readShellChannels(): ShellChannels {
  return shellChannelsFrom(readFileSync(API_MANIFEST_PATH, 'utf8'))
}

export const PRELOAD_PATH = 'src/preload/index.ts'

/**
 * The e2e bridge's channels (`window.__copseE2e`, every one `test:`), from
 * the preload's source. Only an e2e shell build (`COPSE_SHELL_E2E=1`) opens
 * them, the build that also compiles the test scenarios in; a shell build for
 * anything else compiles them out and keeps them closed.
 */
export function testBridgeChannelsFrom(preloadSource: string): string[] {
  const channels = new Set<string>()
  for (const [, channel] of preloadSource.matchAll(
    /ipcRenderer\s*\.\s*invoke\(\s*'(test:[\w.:-]+)'/g,
  ))
    channels.add(channel ?? '')
  return [...channels].sort()
}
