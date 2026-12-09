import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { shellInstanceId } from './tauri-shell-instance.mts'

/** What the shell accepts (`instance_id` in tauri-shell's src/main.rs). */
const D_BUS_NAME = /^(?=.{1,64}$)[A-Za-z_][\w-]*(\.[A-Za-z_][\w-]*)+$/

describe('the shell instance id', () => {
  it('is one D-Bus name per profile, the same on every launch', () => {
    const daily = shellInstanceId({ COPSE_DIR: '/home/me/.copse' })
    assert.match(daily, D_BUS_NAME)
    assert.equal(shellInstanceId({ COPSE_DIR: '/home/me/.copse' }), daily)
    // The same profile, however it is spelt.
    assert.equal(shellInstanceId({ COPSE_DIR: '/home/me/.copse/' }), daily)
    assert.equal(
      shellInstanceId({
        COPSE_DIR: '/home/me/.copse',
        COPSE_PANEL_USER_DATA: '/home/me/.copse/user-data',
      }),
      daily,
    )
  })

  it('differs between profiles', () => {
    const ids = new Set([
      shellInstanceId({ COPSE_DIR: '/home/me/.copse' }),
      shellInstanceId({ COPSE_DIR: '/tmp/e2e-profile' }),
      shellInstanceId({
        COPSE_DIR: '/home/me/.copse',
        COPSE_PANEL_USER_DATA: '/tmp/e2e-user-data',
      }),
    ])
    assert.equal(ids.size, 3)
    for (const id of ids) assert.match(id, D_BUS_NAME)
  })

  it('names nothing of the profile path', () => {
    assert.doesNotMatch(
      shellInstanceId({ COPSE_DIR: '/home/someone/profile' }),
      /someone|home|profile/,
    )
  })
})
