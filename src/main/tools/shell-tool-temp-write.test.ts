import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtemp, realpath, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { setProjectSandboxEnabled } from '../project-sandbox/enabled.ts'
import { runWithActiveRunIdentity } from '../services/active-run-identity.ts'
import { setApprovalHandler, type ApprovalRequest } from '../services/approval.ts'
import { ToolRegistry, setPermissionGateForTests } from '../services/tool-registry.ts'
import { runWithThreadExecutionContext } from '../services/thread-execution-context.ts'
import { setWorkspaceRootForTest } from '../services/workspace.ts'
import { setWorkspaceTrusted } from '../services/security/workspace-trust.ts'
import { clearTempWriteGrants } from '../services/security/temp-write-grant.ts'
import { setSetting } from '../services/storage/settings.ts'
import { AUTO_APPROVAL_LEVEL_SETTING } from '@shared/auto-approval.ts'
import { runShellTool } from './shell-tool.ts'
import { verifyTodoCheck } from '../services/todo-verification.ts'

async function withShell(
  run: (fixture: {
    root: string
    target: string
    registry: ToolRegistry
    execute: (command: string, signal?: AbortSignal) => Promise<unknown>
  }) => Promise<void>,
): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'copse-temp-route-')))
  const root = join(base, 'project')
  await mkdir(root)
  const target = `/tmp/copse-temp-route-${randomUUID()}.log`
  const restoreWorkspace = setWorkspaceRootForTest(root)
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'darwin' })
  setPermissionGateForTests(null)
  clearTempWriteGrants()
  setWorkspaceTrusted(root, true)
  mock.method(SandboxManager, 'isSandboxingEnabled', () => true)
  setProjectSandboxEnabled(true)
  await setSetting('autoRunSandboxCommands', true)
  await setSetting('safetyClassifierEnabled', false)
  await setSetting(AUTO_APPROVAL_LEVEL_SETTING, 'off')
  const registry = new ToolRegistry()
  registry.register(runShellTool)
  const context = {
    projectId: 'project',
    threadId: 'thread',
    projectRoot: root,
    root,
    checkoutMode: 'shared' as const,
    branch: null,
  }
  const execute = (command: string, signal = new AbortController().signal): Promise<unknown> =>
    runWithActiveRunIdentity('thread', () =>
      runWithThreadExecutionContext(context, () =>
        registry.execute('run_shell', { command }, signal),
      ),
    )
  try {
    await run({ root, target, registry, execute })
  } finally {
    setApprovalHandler(null)
    clearTempWriteGrants()
    setProjectSandboxEnabled(false)
    setWorkspaceTrusted(root, false)
    mock.restoreAll()
    restoreWorkspace()
    if (platform) Object.defineProperty(process, 'platform', platform)
    await rm(target, { force: true })
    await rm(base, { recursive: true, force: true })
  }
}

describe('registry-bound run_shell temp writes', () => {
  it('refuses an approved route whose inspected script disappears before execution', async () => {
    await withShell(async ({ root, target, execute }) => {
      const script = join(root, 'server.js')
      await writeFile(script, "console.log('ready')\n")
      const prompts: ApprovalRequest[] = []
      setApprovalHandler(async (request) => {
        prompts.push(request)
        await rm(script)
        return { approved: true, remember: false }
      })
      const outcome = await execute(`node server.js > ${target} || printf outside-executed`).then(
        (result) => result,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      assert.equal(prompts.length, 1)
      assert.equal(prompts[0]?.cause, 'shell-temp-write')
      assert.match(String(outcome), /Temporary write targets changed after approval/)
      assert.doesNotMatch(String(outcome), /outside-executed/)
      await assert.rejects(readFile(target), { code: 'ENOENT' })
    })
  })

  it('refuses a symlink introduced while the narrow approval is pending, before shell execution', async () => {
    await withShell(async ({ root, target, execute }) => {
      const sentinel = join(root, 'sentinel')
      await writeFile(sentinel, 'unchanged')
      const prompts: ApprovalRequest[] = []
      let wrapped = 0
      mock.method(SandboxManager, 'wrapWithSandboxArgv', () => {
        wrapped++
        throw new Error('A changed temp target must not reach the contained runner')
      })
      // withShell models Darwin routing. Linux does not have Darwin's fixed
      // /tmp -> /private/tmp alias: model only this fixture target's lstat so
      // the actual symlink is inspected in the canonical profile spelling.
      // On macOS, keep the real filesystem inspection unmocked.
      let restoreInspection: (() => void) | undefined
      if ((await realpath('/tmp')) !== '/private/tmp') {
        const canonical = target.replace(/^\/tmp(?=\/)/, '/private/tmp')
        const inspect = fs.lstatSync
        const inspection = mock.method(
          fs,
          'lstatSync',
          (...args: Parameters<typeof fs.lstatSync>) => {
            if (args[0] === canonical) args[0] = target
            return inspect(...args)
          },
        )
        syncBuiltinESMExports()
        restoreInspection = (): void => {
          inspection.mock.restore()
          syncBuiltinESMExports()
        }
      }
      try {
        setApprovalHandler(async (request) => {
          prompts.push(request)
          await symlink(sentinel, target)
          return { approved: true, remember: false }
        })
        const outcome = await execute(`echo approved > ${target}`).then(
          (result) => result,
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        )
        assert.equal(prompts.length, 1)
        assert.equal(prompts[0]?.cause, 'shell-temp-write')
        assert.match(
          String(outcome),
          /Temp write target traverses a symlink|Temporary write targets changed/,
        )
        assert.equal(wrapped, 0)
        assert.equal(await readFile(sentinel, 'utf8'), 'unchanged')
      } finally {
        restoreInspection?.()
      }
    })
  })

  it('keeps an unchanged approved target on the contained runner', async () => {
    await withShell(async ({ target, execute }) => {
      let wrapped = 0
      mock.method(SandboxManager, 'cleanupAfterCommand', () => undefined)
      mock.method(
        SandboxManager,
        'wrapWithSandboxArgv',
        (...args: Parameters<typeof SandboxManager.wrapWithSandboxArgv>) => {
          wrapped++
          const canonical = target.replace(/^\/tmp(?=\/)/, '/private/tmp')
          const writePaths = args[2]?.filesystem?.allowWrite ?? []
          assert.deepEqual(
            writePaths.filter((path) => path.startsWith('/private/tmp/copse-temp-route-')).sort(),
            [canonical, `${canonical}/**`].sort(),
            'the runtime profile contains exactly this approved temp target and its subtree',
          )
          return Promise.resolve({
            argv: ['/bin/sh', '-c', 'printf contained'],
            env: { ...process.env },
          })
        },
      )
      setApprovalHandler(() => Promise.resolve({ approved: true, remember: false }))
      const outcome = await execute(`echo approved > ${target}`)
      assert.equal(wrapped, 1)
      assert.match(typeof outcome === 'string' ? outcome : JSON.stringify(outcome), /contained/)
    })
  })

  it('does not execute after cancellation during narrow approval', async () => {
    await withShell(async ({ target, execute }) => {
      const controller = new AbortController()
      setApprovalHandler(() => {
        controller.abort()
        return Promise.resolve({ approved: true, remember: false })
      })
      const outcome = await execute(`echo approved > ${target}`, controller.signal).catch(
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      assert.match(String(outcome), /cancel|abort/i)
      await assert.rejects(readFile(target), { code: 'ENOENT' })
    })
  })

  it('keeps unsupported Linux temp overlays on the ordinary external approval route', async () => {
    await withShell(async ({ target, execute }) => {
      Object.defineProperty(process, 'platform', { value: 'linux' })
      const prompts: ApprovalRequest[] = []
      let wrapped = 0
      mock.method(SandboxManager, 'wrapWithSandboxArgv', () => {
        wrapped++
        throw new Error('No contained temp overlay was approved')
      })
      setApprovalHandler((request) => {
        prompts.push(request)
        return Promise.resolve({ approved: true, remember: false })
      })
      await execute(`echo approved > ${target}`)
      assert.equal(prompts.length, 1)
      assert.equal(prompts[0]?.scope, 'external')
      assert.notEqual(prompts[0].cause, 'shell-temp-write')
      assert.equal(wrapped, 0)
      assert.equal(await readFile(target, 'utf8'), 'approved\n')
    })
  })

  it('gives the actual todo caller an external question and safely respects its rejection', async () => {
    await withShell(async ({ root, target }) => {
      const prompts: ApprovalRequest[] = []
      setApprovalHandler((request) => {
        prompts.push(request)
        return Promise.resolve({ approved: false, remember: false })
      })
      const outcome = await runWithActiveRunIdentity('thread', () =>
        runWithThreadExecutionContext(
          {
            projectId: 'project',
            threadId: 'thread',
            projectRoot: root,
            root,
            checkoutMode: 'shared',
            branch: null,
          },
          () =>
            verifyTodoCheck(
              { kind: 'shell', command: `echo approved > ${target}` },
              new AbortController().signal,
            ),
        ),
      )
      assert.equal(outcome.passed, false)
      assert.equal(prompts.length, 1)
      assert.equal(prompts[0]?.scope, 'external')
      assert.notEqual(prompts[0].cause, 'shell-temp-write')
      await assert.rejects(readFile(target), { code: 'ENOENT' })
    })
  })
})
