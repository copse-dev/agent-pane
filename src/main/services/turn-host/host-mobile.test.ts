import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  HostMobile,
  mobileServedAfterQuit,
  setMobileConnectedWhileClosed,
  type HostMobileServer,
} from './host-mobile.ts'
import { isRendererWritableSettingKey } from '../storage/settings-writable.ts'
import { updateSettings } from '../storage/settings-transaction.ts'

interface State {
  open: boolean
  wanted: boolean
  /** Set to make the next starts fail with this reason. */
  fails?: string
  now?: number
  /** Runs while the profile is reread. */
  duringReread?: () => void
}

function mobile(state: State): {
  phones: HostMobile
  events: string[]
  logs: string[]
  fire: () => void
  /** Stop the last listener on its own, as an error after binding does. */
  crash: () => void
} {
  const events: string[] = []
  const logs: string[] = []
  let tick: (() => void) | null = null
  let running: { value: boolean } | null = null
  const phones = new HostMobile({
    wanted: (): boolean => state.wanted,
    appOpen: (): boolean => state.open,
    refreshProfile: (): Promise<void> => {
      events.push('reread')
      state.duringReread?.()
      return Promise.resolve()
    },
    serve: (): Promise<HostMobileServer> => {
      if (state.fails !== undefined) {
        events.push('fail')
        return Promise.reject(new Error(state.fails))
      }
      events.push('serve')
      const live = { value: true }
      running = live
      return Promise.resolve({
        isRunning: (): boolean => live.value,
        close: (): Promise<void> => {
          live.value = false
          events.push('close')
          return Promise.resolve()
        },
      })
    },
    log: (line): void => {
      logs.push(line)
    },
    now: (): number => state.now ?? 0,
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
    logs,
    fire: (): void => {
      tick?.()
    },
    crash: (): void => {
      if (running) running.value = false
    },
  }
}

describe('HostMobile', () => {
  it('serves the paired phones once the app is closed and the user wants it', async () => {
    const state: State = { open: false, wanted: true }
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

  it('serves nothing when an app opened while it reread the profile', async () => {
    const state: State = { open: false, wanted: true }
    state.duringReread = (): void => {
      state.open = true
    }
    const { phones, events } = mobile(state)
    await phones.check()
    assert.deepEqual(events, ['reread'])
    assert.equal(phones.serving, false)
  })

  it('starts a listener again that stopped on its own', async () => {
    const { phones, events, crash } = mobile({ open: false, wanted: true })
    await phones.check()
    crash()
    await phones.check()
    assert.deepEqual(events, ['reread', 'serve', 'serve'])
    assert.equal(phones.serving, true)
  })

  it('backs off after a failed start and logs each reason once', async () => {
    const state: State = {
      open: false,
      wanted: true,
      fails: 'its saved network address is not available',
      now: 0,
    }
    const { phones, events, logs } = mobile(state)
    await phones.check()
    // Within the first wait: no new attempt.
    state.now = 1_000
    await phones.check()
    state.now = 2_000
    await phones.check()
    // The second wait is twice the first.
    state.now = 5_000
    await phones.check()
    state.now = 6_000
    await phones.check()
    assert.deepEqual(events, ['reread', 'fail', 'fail', 'fail'])
    assert.deepEqual(logs, [
      'could not serve Mobile Companion: its saved network address is not available',
    ])
    // It serves at the next attempt once it can.
    delete state.fails
    state.now = 60_000
    await phones.check()
    assert.equal(phones.serving, true)
  })

  it('tries again at once after an app has been open', async () => {
    const state: State = { open: false, wanted: true, fails: 'port in use', now: 0 }
    const { phones, events } = mobile(state)
    await phones.check()
    state.open = true
    await phones.check()
    state.open = false
    delete state.fails
    await phones.check()
    assert.deepEqual(events, ['reread', 'fail', 'reread', 'serve'])
  })

  it('serves nothing when the setting is off', async () => {
    const { phones, events } = mobile({ open: false, wanted: false })
    await phones.check()
    assert.deepEqual(events, ['reread'])
    assert.equal(phones.serving, false)
  })

  it('closes the listener when an app opens, and serves again once it closes', async () => {
    const state: State = { open: false, wanted: true }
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
    const state: State = { open: false, wanted: true }
    const { phones, events } = mobile(state)
    await phones.check()
    state.wanted = false
    await phones.check()
    assert.deepEqual(events, ['reread', 'serve', 'close'])
  })

  it('frees the port for an attaching app before it settles', async () => {
    const state: State = { open: false, wanted: true }
    const { phones, events } = mobile(state)
    await phones.check()
    await phones.handBack()
    assert.deepEqual(events, ['reread', 'serve', 'close'])
    assert.equal(phones.serving, false)
  })

  it('waits for a start in progress before handing the port back', async () => {
    const state: State = { open: false, wanted: true }
    const { phones, events } = mobile(state)
    const checking = phones.check()
    const handing = phones.handBack()
    await Promise.all([checking, handing])
    assert.deepEqual(events, ['reread', 'serve', 'close'])
    assert.equal(phones.serving, false)
  })

  it('checks on its clock, and stop closes the listener', async () => {
    const state: State = { open: true, wanted: true }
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
    const state: State = { open: false, wanted: true }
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

describe('the switch that keeps the phones connected after Copse closes', () => {
  function attempt(
    on: boolean,
    current: unknown,
    answer: boolean,
    platform: NodeJS.Platform = 'darwin',
  ): Promise<{ result: string; asked: number; saved: boolean[] }> {
    let asked = 0
    const saved: boolean[] = []
    return setMobileConnectedWhileClosed(on, {
      current,
      confirm: () => {
        asked += 1
        return Promise.resolve(answer)
      },
      save: (value) => {
        saved.push(value)
        return Promise.resolve()
      },
      platform,
    }).then((result) => ({ result, asked, saved }))
  }

  it('turns on only once the native confirm says so', async () => {
    assert.deepEqual(await attempt(true, false, true), { result: 'saved', asked: 1, saved: [true] })
    assert.deepEqual(await attempt(true, false, false), { result: 'declined', asked: 1, saved: [] })
    // Already on, or turning off: nothing to confirm.
    assert.deepEqual(await attempt(true, true, false), { result: 'saved', asked: 0, saved: [true] })
    assert.deepEqual(await attempt(false, true, false), {
      result: 'saved',
      asked: 0,
      saved: [false],
    })
  })

  it('cannot be turned on on Windows, where no host serves the phones', async () => {
    assert.deepEqual(await attempt(true, false, true, 'win32'), {
      result: 'declined',
      asked: 0,
      saved: [],
    })
    assert.deepEqual(await attempt(false, true, true, 'win32'), {
      result: 'saved',
      asked: 0,
      saved: [false],
    })
  })

  it('cannot be set through the ordinary settings calls', async () => {
    assert.equal(isRendererWritableSettingKey('mobileConnectedWhileClosed'), false)
    await assert.rejects(updateSettings({ mobileConnectedWhileClosed: true }))
  })
})
