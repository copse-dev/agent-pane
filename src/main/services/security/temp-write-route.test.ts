import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  canRetainTempWriteApproval,
  consumeTempWriteApproval,
  retainTempWriteApproval,
  withToolCallRoute,
} from './temp-write-route.ts'

describe('per-invocation temp-write route authority', () => {
  it('requires the native tool scope and cannot survive its invocation', async () => {
    assert.equal(retainTempWriteApproval('echo', '/root', 'thread', ['/tmp/x']), false)
    await withToolCallRoute('run_background', () => {
      assert.equal(canRetainTempWriteApproval(), false)
    })
    await withToolCallRoute('run_shell', () => {
      assert.equal(retainTempWriteApproval('echo', '/root', 'thread', ['/tmp/x']), true)
      assert.deepEqual(consumeTempWriteApproval('echo', '/root', 'thread'), ['/private/tmp/x'])
      assert.throws(() => consumeTempWriteApproval('echo', '/root', 'thread'), /no longer matches/)
    })
    assert.equal(consumeTempWriteApproval('echo', '/root', 'thread'), null)
  })

  it('binds command, root and thread rather than accepting arguments as authority', async () => {
    for (const [command, root, thread] of [
      ['other', '/root', 'thread'],
      ['echo', '/other', 'thread'],
      ['echo', '/root', 'other'],
    ]) {
      await withToolCallRoute('run_shell', () => {
        assert.equal(retainTempWriteApproval('echo', '/root', 'thread', ['/tmp/x']), true)
        assert.throws(
          () => consumeTempWriteApproval(command ?? '', root ?? '', thread ?? ''),
          /no longer matches/,
        )
      })
    }
  })

  it('isolates concurrent and nested invocations even in the same thread', async () => {
    const release = Promise.withResolvers<undefined>()
    const ready = Promise.withResolvers<undefined>()
    const first = withToolCallRoute('run_shell', async () => {
      assert.equal(
        retainTempWriteApproval('first', '/root', 'thread', ['/private/tmp/first']),
        true,
      )
      ready.resolve(undefined)
      await release.promise
      assert.deepEqual(consumeTempWriteApproval('first', '/root', 'thread'), ['/private/tmp/first'])
    })
    await ready.promise
    await withToolCallRoute('run_shell', async () => {
      assert.equal(consumeTempWriteApproval('first', '/root', 'thread'), null)
      assert.equal(
        retainTempWriteApproval('second', '/root', 'thread', ['/private/tmp/second']),
        true,
      )
      await withToolCallRoute('run_shell', () => {
        assert.equal(consumeTempWriteApproval('second', '/root', 'thread'), null)
      })
      await Promise.resolve()
      assert.deepEqual(consumeTempWriteApproval('second', '/root', 'thread'), [
        '/private/tmp/second',
      ])
    })
    release.resolve(undefined)
    await first
  })
  it('revokes authority inherited by detached async work when the invocation finishes', async () => {
    const release = Promise.withResolvers<undefined>()
    let detached: Promise<boolean> | undefined
    await withToolCallRoute('run_shell', () => {
      detached = release.promise.then(() => canRetainTempWriteApproval())
    })
    release.resolve(undefined)
    assert.equal(await detached, false)
  })
})
