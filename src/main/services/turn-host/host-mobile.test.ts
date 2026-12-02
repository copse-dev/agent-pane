import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { HostMobile, mobileServedAfterQuit, type HostMobileServer } from './host-mobile.ts'

function mobile(state: { open: boolean; wanted: boolean; serves?: boolean }): {
  phones: HostMobile
  events: string[]
  fire: () => void
} {
  const events: string[] = []
  let tick: (() => void) | null = null
  const phones = new HostMobile({
    wanted: (): boolean => state.wanted,
    appOpen: (): boolean => state.open,
    refreshProfile: (): Promise<void> => {
      events.push('reread')
      return Promise.resolve()
    },
    serve: (): Promise<HostMobileServer | null> => {
      if (state.serves === false) return Promise.resolve(null)
      events.push('serve')
      return Promise.resolve({
        close: (): Promise<void> => {
          events.push('close')
          return Promise.resolve()
        },
      })
    },
    log: (): undefined => undefined,
    every: (_ms, fire): (() => void) => {
      tick = fire
      return (): void => {
        tick = null
      }
    },
  })
  return {
    phones,
    events,
    fire: (): void => {
      tick?.()
    },
  }
}

describe('HostMobile', () => {
  it('serves the paired phones once the app is closed and the user wants it', async () => {
    const state = { open: false, wanted: true }
    const { phones, events } = mobile(state)
    await phones.check()
    assert.deepEqual(events, ['reread', 'serve'])
    assert.equal(phones.serving, true)
    // Already serving: a later check starts nothing more.
    await phones.check()
    assert.deepEqual(events, ['reread', 'serve'])
  })

  it('serves nothing while an app is open', async () => {
    const { phones, events } = mobile({ open: true, wanted: true })
    await phones.check()
    assert.deepEqual(events, [])
    assert.equal(phones.serving, false)
  })

  it('serves nothing when the setting is off', async () => {
    const { phones, events } = mobile({ open: false, wanted: false })
    await phones.check()
    assert.deepEqual(events, ['reread'])
    assert.equal(phones.serving, false)
  })

  it('closes the listener when an app opens, and serves again once it closes', async () => {
    const state = { open: false, wanted: true }
    const { phones, events } = mobile(state)
    await phones.check()
    state.open = true
    await phones.check()
    assert.equal(phones.serving, false)
    state.open = false
    await phones.check()
    // The profile is read again after the app closed: it may have turned the setting off.
    assert.deepEqual(events, ['reread', 'serve', 'close', 'reread', 'serve'])
  })

  it('closes the listener when the setting is turned off', async () => {
    const state = { open: false, wanted: true }
    const { phones, events } = mobile(state)
    await phones.check()
    state.wanted = false
    await phones.check()
    assert.deepEqual(events, ['reread', 'serve', 'close'])
  })

  it('frees the port for an attaching app before it settles', async () => {
    const state = { open: false, wanted: true }
    const { phones, events } = mobile(state)
    await phones.check()
    await phones.handBack()
    assert.deepEqual(events, ['reread', 'serve', 'close'])
    assert.equal(phones.serving, false)
  })

  it('waits for a start in progress before handing the port back', async () => {
    const state = { open: false, wanted: true }
    const { phones, events } = mobile(state)
    const checking = phones.check()
    const handing = phones.handBack()
    await Promise.all([checking, handing])
    assert.deepEqual(events, ['reread', 'serve', 'close'])
    assert.equal(phones.serving, false)
  })

  it('checks on its clock, and stop closes the listener', async () => {
    const state = { open: true, wanted: true }
    const { phones, events, fire } = mobile(state)
    phones.start()
    state.open = false
    fire()
    await phones.check()
    assert.equal(phones.serving, true)
    await phones.stop()
    assert.equal(phones.serving, false)
    assert.equal(events.at(-1), 'close')
  })

  it('holds the host up only while the user wants it', () => {
    const state = { open: false, wanted: true }
    const { phones } = mobile(state)
    assert.equal(phones.holdsUp(), true)
    state.wanted = false
    assert.equal(phones.holdsUp(), false)
  })
})

describe('mobileServedAfterQuit', () => {
  it('needs the setting on and Mobile Companion enabled', () => {
    assert.equal(
      mobileServedAfterQuit({ setting: true, companionEnabled: true, platform: 'darwin' }),
      true,
    )
    assert.equal(
      mobileServedAfterQuit({ setting: true, companionEnabled: false, platform: 'darwin' }),
      false,
    )
    assert.equal(
      mobileServedAfterQuit({ setting: false, companionEnabled: true, platform: 'linux' }),
      false,
    )
    assert.equal(
      mobileServedAfterQuit({ setting: 'yes', companionEnabled: true, platform: 'linux' }),
      false,
    )
  })

  it('is never on Windows', () => {
    assert.equal(
      mobileServedAfterQuit({ setting: true, companionEnabled: true, platform: 'win32' }),
      false,
    )
  })
})
