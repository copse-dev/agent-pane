import assert from 'node:assert/strict'
import { describe, it, mock } from 'node:test'
import { quitUnattended } from './unattended-quit.ts'

describe('an unattended quit of the sidecar', () => {
  it("quits through main's unattended path, and exits anyway if the quit stalls", () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const exits: number[] = []
      const signals: string[] = []
      // Main's handler, with a confirmation that never comes back (or was cancelled).
      quitUnattended(
        {
          emit: (signal): boolean => {
            signals.push(signal)
            return true
          },
          exit: (code): void => {
            exits.push(code)
          },
        },
        1_000,
      )
      assert.deepEqual(signals, ['SIGTERM'])
      assert.deepEqual(exits, [])
      mock.timers.tick(1_000)
      assert.deepEqual(exits, [1])
    } finally {
      mock.timers.reset()
    }
  })

  it('exits at once when main has no handler yet', () => {
    const exits: number[] = []
    quitUnattended({ emit: (): boolean => false, exit: (code): void => void exits.push(code) })
    assert.deepEqual(exits, [1])
  })
})
