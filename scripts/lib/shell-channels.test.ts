import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  PRELOAD_PATH,
  readShellChannels,
  shellChannelsFrom,
  testBridgeChannelsFrom,
  type ShellPlumbing,
} from './shell-channels.mts'

/** Preloads the ws-bridge bundle does not carry: other windows' own preloads. */
const OTHER_WINDOWS = new Set([
  'video-decoder.ts',
  'protected-prompt.ts',
  'protected-confirmation.ts',
  'high-risk-confirm.ts',
])

/** The literal channels the main window's preload sources call. */
function preloadLiterals(): { invoke: string[]; send: string[] } {
  const invoke = new Set<string>()
  const send = new Set<string>()
  for (const name of readdirSync('src/preload')) {
    if (!name.endsWith('.ts') || name.endsWith('.test.ts') || name.endsWith('.d.ts')) continue
    if (OTHER_WINDOWS.has(name)) continue
    const source = readFileSync(join('src/preload', name), 'utf8')
    for (const [, kind, channel] of source.matchAll(
      /ipcRenderer\s*\.\s*(invoke|send)\(\s*'([^']+)'/g,
    ))
      (kind === 'invoke' ? invoke : send).add(channel ?? '')
  }
  // The e2e bridge is compiled out of a release and gated on COPSE_E2E besides.
  const shipped = (set: Set<string>): string[] =>
    [...set].filter((channel) => !channel.startsWith('test:')).sort()
  return { invoke: shipped(invoke), send: shipped(send) }
}

describe('shell channel allowlist', () => {
  it('is exactly what the main window preload calls, less the test bridge', () => {
    assert.deepEqual(readShellChannels(), preloadLiterals())
  })

  it('names every channel of the e2e bridge, and nothing else, for an e2e shell build', () => {
    const channels = testBridgeChannelsFrom(readFileSync(PRELOAD_PATH, 'utf8'))
    assert.ok(channels.includes('test:setMockScenario'))
    assert.ok(channels.includes('test:mockScenarioStatus'))
    assert.ok(channels.every((channel) => channel.startsWith('test:')))
    assert.deepEqual(
      testBridgeChannelsFrom(
        "ipcRenderer.invoke('settings:get')\nipcRenderer.invoke( 'test:markQuit')\nipcRenderer.send('test:x')",
      ),
      ['test:markQuit'],
    )
  })

  it('reads nothing from the capabilities file, which grants no transport anything', () => {
    const capabilities: unknown = JSON.parse(
      readFileSync('docs/remote-client-capabilities.json', 'utf8'),
    )
    assert.equal(
      typeof capabilities === 'object' && capabilities !== null && 'shellPlumbing' in capabilities,
      false,
    )
  })

  it('leaves test and other-window channels closed', () => {
    const { invoke } = readShellChannels()
    assert.equal(
      invoke.some((channel) => channel.startsWith('test:')),
      false,
    )
    assert.equal(invoke.includes('protected-prompt:submit'), false)
  })

  it('refuses plumbing that repeats the manifest, and a manifest that is not whole', () => {
    const manifest = (invoke: string[]): string =>
      JSON.stringify({
        channels: {
          invoke: Object.fromEntries(invoke.map((channel) => [channel, {}])),
          send: {},
        },
      })
    const plumbing = (invoke: string[]): ShellPlumbing => ({ invoke, send: [] })
    const many = Array.from({ length: 120 }, (_, index) => `a:c${String(index)}`)
    assert.equal(shellChannelsFrom(manifest(many), plumbing(['remote:reply'])).invoke.length, 121)
    assert.throws(() => shellChannelsFrom(manifest(many), plumbing(['a:c1'])), /in the manifest/)
    assert.throws(
      () => shellChannelsFrom(manifest(many), plumbing(['b:x', 'b:x'])),
      /listed twice|twice/,
    )
    assert.throws(() => shellChannelsFrom(manifest(['a:b']), plumbing([])), /whole/)
  })
})
