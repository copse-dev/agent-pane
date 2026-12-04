import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NativeTerminalIntent } from './native-terminal-intent.ts'

const target = { projectId: 'example', threadId: 'scratch', root: '/workspace/example' }

test('requires an explicit native action and consumes it once', () => {
  const intent = new NativeTerminalIntent<object>()
  const owner = {}
  assert.equal(intent.consume(owner, target), false)
  intent.record(owner, target)
  assert.equal(intent.consume(owner, target), true)
  assert.equal(intent.consume(owner, target), false)
})

test('binds the action to the original window and checkout', () => {
  const intent = new NativeTerminalIntent<object>()
  const owner = {}
  intent.record(owner, target)
  assert.equal(intent.consume({}, target), false)
  assert.equal(intent.consume(owner, { ...target, root: '/workspace/other' }), false)
  assert.equal(intent.consume(owner, target), false)
})

test('does not leave a native action available later', () => {
  let now = 0
  const intent = new NativeTerminalIntent<object>(() => now)
  const owner = {}
  intent.record(owner, target)
  now = 3_000
  assert.equal(intent.consume(owner, target), false)
})
