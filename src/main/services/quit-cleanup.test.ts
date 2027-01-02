import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { beforeQuitStep } from './quit-cleanup.ts'

describe('a before-quit', () => {
  it('starts the cleanup when none has started', () => {
    assert.equal(beforeQuitStep({ started: false, finished: false }), 'begin')
  })

  it('holds, changing nothing, while a cleanup runs', () => {
    // A second quit (a signal, or the shell going) arrives during the first's cleanup.
    assert.equal(beforeQuitStep({ started: true, finished: false }), 'hold')
  })

  it('lets the quit through once the cleanup has finished', () => {
    assert.equal(beforeQuitStep({ started: true, finished: true }), 'let-through')
  })
})
