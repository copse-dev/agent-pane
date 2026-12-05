// The channels a non-Electron shell's renderer may call over the WebSocket
// transport (`docs/plans/harness-worker-roadmap.md`, R9 step 3;
// `docs/plans/client-server-split.md` step 3).
//
// Under Electron the renderer reaches only what the preload exposes. Over the
// WebSocket any page script could open its own socket, so the sidecar must
// enforce the same surface or a renderer compromise would reach every
// registered ipcMain channel. The surface is the published API manifest
// (`schemas/api-protocol.manifest.json`, generated from `ApiClient` and the
// preload bindings) plus the few reviewed preload plumbing channels listed in
// `docs/remote-client-capabilities.json` under `shellPlumbing`. Test bridges
// and the protected-prompt window are on neither, so they stay closed.

import { readFileSync } from 'node:fs'
import { z } from 'zod'

export const API_MANIFEST_PATH = 'schemas/api-protocol.manifest.json'
export const CAPABILITIES_PATH = 'docs/remote-client-capabilities.json'

const channelName = z.string().regex(/^[\w.-]+:[\w.:-]+$/)
const manifestSchema = z.object({
  channels: z.object({
    invoke: z.record(channelName, z.unknown()),
    send: z.record(channelName, z.unknown()),
  }),
})
const capabilitiesSchema = z.object({
  shellPlumbing: z.object({
    invoke: z.array(channelName),
    send: z.array(channelName),
  }),
})

export interface ShellChannels {
  invoke: string[]
  send: string[]
}

/** The allowlist from the two documents' text; throws when either is malformed. */
export function shellChannelsFrom(manifestText: string, capabilitiesText: string): ShellChannels {
  const manifest = manifestSchema.parse(JSON.parse(manifestText))
  const { shellPlumbing } = capabilitiesSchema.parse(JSON.parse(capabilitiesText))
  const merge = (kind: keyof ShellChannels): string[] => {
    const published = Object.keys(manifest.channels[kind])
    for (const channel of shellPlumbing[kind])
      if (published.includes(channel))
        throw new Error(`${kind} channel ${channel} is in the manifest; drop it from shellPlumbing`)
    const all = new Set([...published, ...shellPlumbing[kind]])
    if (all.size !== published.length + shellPlumbing[kind].length)
      throw new Error(`shellPlumbing lists a ${kind} channel twice`)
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
  return shellChannelsFrom(
    readFileSync(API_MANIFEST_PATH, 'utf8'),
    readFileSync(CAPABILITIES_PATH, 'utf8'),
  )
}
