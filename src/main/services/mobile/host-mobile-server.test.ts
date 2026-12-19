import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  mobileCompanionEnabled,
  NothingToServe,
  startHostMobileServer,
} from './host-mobile-server.ts'
import type { MobileServer, startMobileServer } from './mobile-server.ts'

const dirs: string[] = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function profile(preference: object | null): string {
  const root = mkdtempSync(join(tmpdir(), 'host-mobile-server-'))
  dirs.push(root)
  if (preference !== null) {
    mkdirSync(join(root, 'lan'), { recursive: true })
    writeFileSync(join(root, 'lan', 'service.json'), JSON.stringify(preference))
    // The root the app minted when the phones paired.
    writeFileSync(join(root, 'lan', 'ca.crt'), 'root')
    writeFileSync(join(root, 'lan', 'ca.key'), 'key')
  }
  return root
}

const lan = (): { address: string; interfaceName: string; virtual: boolean }[] => [
  { address: '192.168.1.5', interfaceName: 'en0', virtual: false },
]

type StartOptions = Parameters<typeof startMobileServer>[0]

function recordingStart(): { start: typeof startMobileServer; started: StartOptions[] } {
  const started: StartOptions[] = []
  return {
    started,
    start: (options): Promise<MobileServer> => {
      started.push(options)
      const server: MobileServer = {
        url: `https://${options.address}:42773`,
        address: options.address,
        port: 42773,
        rootPath: '',
        devices: options.devices,
        isRunning: () => true,
        acceptRelayed: () => undefined,
        close: () => Promise.resolve(),
      }
      return Promise.resolve(server)
    },
  }
}

describe('startHostMobileServer', () => {
  it('serves the saved address, refuses pairing and never frames for the relay', async () => {
    const dataRoot = profile({ enabled: true, address: '192.168.1.5' })
    const { start, started } = recordingStart()
    await startHostMobileServer({ dataRoot, addresses: lan, start })
    assert.equal(started.length, 1)
    const options = started[0]
    assert.ok(options)
    assert.equal(options.address, '192.168.1.5')
    assert.equal(
      await options.approvePair('phone', '123456', new AbortController().signal, {
        trustedName: false,
        relayed: false,
      }),
      null,
    )
    assert.equal(options.shellFraming?.(), false)
    // No trusted name saved: only the LAN address is served.
    assert.equal(options.publicIdentity, undefined)
  })

  it('serves nothing while Mobile Companion is off', async () => {
    const { start, started } = recordingStart()
    await assert.rejects(
      startHostMobileServer({ dataRoot: profile({ enabled: false }), addresses: lan, start }),
      NothingToServe,
    )
    await assert.rejects(
      startHostMobileServer({ dataRoot: profile(null), addresses: lan, start }),
      NothingToServe,
    )
    assert.equal(started.length, 0)
  })

  it('serves nothing without the certificate the paired phones trust, rather than mint one', async () => {
    const { start, started } = recordingStart()
    const dataRoot = profile({ enabled: true, address: '192.168.1.5' })
    rmSync(join(dataRoot, 'lan', 'ca.key'))
    await assert.rejects(
      startHostMobileServer({ dataRoot, addresses: lan, start }),
      /certificate paired phones trust is missing/,
    )
    assert.equal(started.length, 0)
  })

  it('serves nothing when the saved address is gone', async () => {
    const { start, started } = recordingStart()
    await assert.rejects(
      startHostMobileServer({
        dataRoot: profile({ enabled: true, address: '10.0.0.9' }),
        addresses: lan,
        start,
      }),
      /saved network address is not available/,
    )
    assert.equal(started.length, 0)
  })
})

describe('mobileCompanionEnabled', () => {
  it('reads the saved choice, and is off without one', () => {
    assert.equal(mobileCompanionEnabled(profile({ enabled: true, address: '192.168.1.5' })), true)
    assert.equal(mobileCompanionEnabled(profile({ enabled: false })), false)
    assert.equal(mobileCompanionEnabled(profile(null)), false)
  })
})
