import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnPtyInProjectSandbox } from './spawn.ts'

test('a project PTY refuses unconfined fallback when the sandbox has not started', async () => {
  await assert.rejects(
    spawnPtyInProjectSandbox('/bin/bash', {
      cols: 80,
      rows: 24,
      cwd: process.cwd(),
      executionTarget: { kind: 'local' },
      requireSandbox: true,
    }),
    /requires a local sandbox/,
  )
})
