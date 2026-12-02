import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import {
  copseAppOpen,
  HostSchedules,
  schedulesRunAfterQuit,
  type HostSchedulesDependencies,
} from './host-schedules.ts'

const dirs: string[] = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function profile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'host-schedules-'))
  dirs.push(dir)
  return dir
}

function schedules(state: { open: boolean; wanted: boolean }): {
  clock: HostSchedules
  ticks: number[]
  rereads: () => number
  fire: () => void
  armedFor: () => number | null
} {
  const ticks: number[] = []
  let rereads = 0
  let armed: { ms: number; fire: () => void } | null = null
  const deps: HostSchedulesDependencies = {
    tick: (minute) => {
      ticks.push(minute)
      return Promise.resolve()
    },
    wanted: () => state.wanted,
    appOpen: () => state.open,
    refreshProfile: () => {
      rereads += 1
      return Promise.resolve()
    },
    log: () => undefined,
    now: () => 90_000,
    after: (ms, fire) => {
      armed = { ms, fire }
      return () => {
        armed = null
      }
    },
  }
  const clock = new HostSchedules(deps)
  return {
    clock,
    ticks,
    rereads: (): number => rereads,
    fire: (): void => {
      armed?.fire()
    },
    armedFor: (): number | null => armed?.ms ?? null,
  }
}

describe('schedules the host fires while the app is closed', () => {
  it('runs each minute only while no app is open and the user asked for it', async () => {
    const state = { open: false, wanted: true }
    const host = schedules(state)
    await host.clock.runMinute(60_000)
    assert.deepEqual(host.ticks, [60_000])
    assert.equal(host.rereads(), 1, 'with the schedules read fresh')
    state.open = true
    await host.clock.runMinute(120_000)
    state.open = false
    state.wanted = false
    await host.clock.runMinute(180_000)
    assert.deepEqual(host.ticks, [60_000], 'an open app runs them itself; off is off')
  })

  it('wakes on the next minute and keeps the host up while it is wanted', () => {
    const state = { open: false, wanted: true }
    const host = schedules(state)
    host.clock.start()
    assert.equal(host.armedFor(), 30_000, 'from 1:30 to 2:00')
    assert.equal(host.clock.holdsUp(), true)
    state.wanted = false
    assert.equal(host.clock.holdsUp(), false)
    host.clock.stop()
    assert.equal(host.armedFor(), null)
  })

  it('only after a quit with the setting on, the plugin on and a schedule enabled', () => {
    const on = {
      setting: true,
      pluginEnabled: true,
      hasEnabledSchedules: true,
      platform: 'linux' as const,
    }
    assert.equal(schedulesRunAfterQuit(on), true)
    assert.equal(schedulesRunAfterQuit({ ...on, setting: 'yes' }), false)
    assert.equal(schedulesRunAfterQuit({ ...on, pluginEnabled: false }), false)
    assert.equal(schedulesRunAfterQuit({ ...on, hasEnabledSchedules: false }), false)
    assert.equal(schedulesRunAfterQuit({ ...on, platform: 'win32' }), false)
    assert.equal(schedulesRunAfterQuit({ ...on, platform: 'darwin' }), true)
  })
})

describe('whether the app is open', () => {
  it('reads the profile lock an app holds, as well as an attached line', () => {
    const none = profile()
    assert.equal(copseAppOpen(none, () => false)(), false)
    assert.equal(copseAppOpen(none, () => true)(), true)
    const live = profile()
    symlinkSync(`${hostname()}-${String(process.pid)}`, join(live, 'SingletonLock'))
    assert.equal(copseAppOpen(live, () => false)(), true)
    const elsewhere = profile()
    symlinkSync(`not-${hostname()}-${String(process.pid)}`, join(elsewhere, 'SingletonLock'))
    assert.equal(copseAppOpen(elsewhere, () => false)(), false, 'another machine')
    // A lock left by an app that crashed names a pid that is gone.
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    const crashed = profile()
    symlinkSync(`${hostname()}-${String(gone)}`, join(crashed, 'SingletonLock'))
    assert.equal(copseAppOpen(crashed, () => false)(), false, 'an app that crashed')
  })
})
