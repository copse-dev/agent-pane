import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { nonEmptyStringOr } from '@shared/unknown-value.ts'
import { spawnPtyInProjectSandbox } from './project-sandbox/index.ts'
import type { ArchiveEntry } from './services/ssh-worker/ssh-worker-package.ts'
import {
  decidePtySmokeAfterExit,
  requireSshLinuxSandboxHelpers,
  runReleaseSmokeTest,
} from './release-smoke.ts'

async function ptySpawnAvailable(): Promise<boolean> {
  const shell = nonEmptyStringOr(process.env['SHELL'], '/bin/bash')
  try {
    const child = await spawnPtyInProjectSandbox(shell, {
      cols: 80,
      rows: 24,
      cwd: process.cwd(),
      env: process.env,
      unsandboxed: true,
    })
    // A bare kill can return before node-pty releases its helper process, which
    // keeps the test worker alive under the full concurrent suite.
    await new Promise<void>((resolve) => {
      child.onExit(() => {
        resolve()
      })
      child.kill()
    })
    return true
  } catch {
    return false
  }
}

describe('decidePtySmokeAfterExit', () => {
  const marker = 'copse-release-smoke-pty'

  it('resolves when the marker already arrived', () => {
    assert.deepEqual(decidePtySmokeAfterExit({ output: `ok ${marker}\n`, marker, exitCode: 0 }), {
      action: 'resolve',
    })
  })

  it('rejects on non-zero exit without a marker', () => {
    assert.deepEqual(decidePtySmokeAfterExit({ output: '', marker, exitCode: 1 }), {
      action: 'reject',
      message: 'Packaged PTY smoke test exited 1',
    })
  })

  it('reports what the shell printed before a non-zero exit', () => {
    assert.deepEqual(
      decidePtySmokeAfterExit({ output: 'bwrap: setting up uid map\r\n', marker, exitCode: 126 }),
      {
        action: 'reject',
        message: 'Packaged PTY smoke test exited 126: bwrap: setting up uid map',
      },
    )
  })

  it('waits on clean exit without a marker (late onData race)', () => {
    assert.deepEqual(decidePtySmokeAfterExit({ output: '', marker, exitCode: 0 }), {
      action: 'wait',
    })
  })
})

describe('requireSshLinuxSandboxHelpers', () => {
  const helper = (arch: 'arm64' | 'x64'): ArchiveEntry => ({
    path: `node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/${arch}/apply-seccomp`,
    data: Buffer.from([1]),
    mode: 0o755,
  })
  const arm64 = helper('arm64')
  const x64 = helper('x64')

  it('accepts an archive only when it stages both helpers', () => {
    assert.doesNotThrow(() => {
      requireSshLinuxSandboxHelpers([arm64, x64])
    })
  })

  it('rejects a missing arm64 helper independently', () => {
    assert.throws(() => {
      requireSshLinuxSandboxHelpers([x64])
    }, /executable Linux arm64/)
  })

  it('rejects a missing x64 helper independently', () => {
    assert.throws(() => {
      requireSshLinuxSandboxHelpers([arm64])
    }, /executable Linux x64/)
  })

  it('rejects an empty or non-owner-executable helper at the right path', () => {
    assert.throws(() => {
      requireSshLinuxSandboxHelpers([arm64, { ...x64, data: Buffer.alloc(0) }])
    }, /executable Linux x64/)
    // The SSH worker's account owns the staged file; group/other mode doesn't help.
    assert.throws(() => {
      requireSshLinuxSandboxHelpers([{ ...arm64, mode: 0o654 }, x64])
    }, /executable Linux arm64/)
  })
})

describe('runReleaseSmokeTest', () => {
  let workspaceDir: string | undefined
  let previousWorkspaceDir: string | undefined

  afterEach(() => {
    if (workspaceDir) {
      rmSync(workspaceDir, { recursive: true, force: true })
      workspaceDir = undefined
    }
    if (previousWorkspaceDir === undefined) delete process.env['COPSE_WORKSPACE_DIR']
    else process.env['COPSE_WORKSPACE_DIR'] = previousWorkspaceDir
  })

  it('exercises PTY output and thread persistence', async (t) => {
    if (!(await ptySpawnAvailable())) {
      t.skip('PTY spawn unavailable in this environment')
      return
    }
    previousWorkspaceDir = process.env['COPSE_WORKSPACE_DIR']
    workspaceDir = mkdtempSync(join(tmpdir(), 'copse-release-smoke-'))
    process.env['COPSE_WORKSPACE_DIR'] = workspaceDir

    await assert.doesNotReject(() => runReleaseSmokeTest())
  })
})
