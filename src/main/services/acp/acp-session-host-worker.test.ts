import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { describe, it } from 'node:test'
import * as esbuild from 'esbuild'
import { expectStringArray, isRecord, parseJsonUnknown } from '@shared/unknown-value.ts'
import { activeSandboxNetworkScopeLabels } from '../../project-sandbox/network-scope.ts'
import {
  ACP_SESSION_HOST_REQUEST_ENV,
  type AcpSessionHostMessage,
} from './acp-session-host-protocol.ts'
import { parseSessionHostRequest } from './acp-session-host-worker.ts'
import { acpSessionHostRequest } from './acp-session-host.ts'
import { runWithActiveRunIdentity } from '../active-run-identity.ts'
import { ensureWorkspaceTmpDir } from '../../project-sandbox/config.ts'
import {
  initProjectSandbox,
  isProjectSandboxEnabled,
  shutdownProjectSandbox,
  spawnInProjectSandbox,
  afterSandboxedCommand,
} from '../../project-sandbox/index.ts'
import { shutdownAcpChild } from './acp-client.ts'
import { registerInternalWorkspaceRoot, unregisterInternalWorkspaceRoot } from '../workspace.ts'

const REPO_ROOT = process.cwd()
const TEST_OUTPUT_DIR = process.env['COPSE_TEST_OUTPUT_DIR'] ?? join(REPO_ROOT, 'dist-test')
const SANDBOX_RUNTIME_HELPER_MODULE =
  '@anthropic-ai/sandbox-runtime/dist/sandbox/generate-seccomp-filter.js'
const SANDBOX_RUNTIME_JAVA_AGENT_MODULE =
  '@anthropic-ai/sandbox-runtime/dist/sandbox/java-proxy-agent.js'

function makeBundleDir(prefix: string): string {
  const base = join(TEST_OUTPUT_DIR, 'acp-session-host-fixtures')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, prefix))
}

function bundleWorker(outDir: string, sandboxRuntimeAlias?: string): string {
  const outfile = join(outDir, 'acp-session-host-worker.js')
  esbuild.buildSync({
    entryPoints: [join(REPO_ROOT, 'src/main/services/acp/acp-session-host-worker.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    alias: {
      '@shared': join(REPO_ROOT, 'src/shared'),
      ...(sandboxRuntimeAlias
        ? {
            [SANDBOX_RUNTIME_HELPER_MODULE]: sandboxRuntimeAlias,
            [SANDBOX_RUNTIME_JAVA_AGENT_MODULE]: sandboxRuntimeAlias,
            '@anthropic-ai/sandbox-runtime': sandboxRuntimeAlias,
          }
        : {}),
    },
    external: [
      'electron',
      ...(sandboxRuntimeAlias ? [] : ['@anthropic-ai/sandbox-runtime']),
      'shell-quote',
      'node-pty',
      'jsdom',
      '@mozilla/readability',
      'turndown',
      'electron-updater',
    ],
  })
  return outfile
}

const SANDBOX_RUNTIME_STUB = `
import { writeFileSync } from 'node:fs'
let config = null
export const SandboxManager = {
  async initialize(next, ask) {
    config = next
    await ask({ host: 'blocked.example', port: 443 })
  },
  getConfig() { return config },
  updateConfig(next) { config = next },
  isSandboxingEnabled() { return config !== null },
  // Like ASRT 0.0.74: read the wrapping process's env after an await and bake
  // TMPDIR into the command, where it beats the spawn env.
  async wrapWithSandboxArgv(command, shell, overlay) {
    const capture = process.env.COPSE_TEST_OVERLAY_CAPTURE
    if (capture) writeFileSync(capture, JSON.stringify(overlay?.filesystem?.allowRead ?? []))
    const filesystemCapture = process.env.COPSE_TEST_FILESYSTEM_CAPTURE
    if (filesystemCapture) writeFileSync(filesystemCapture, JSON.stringify(overlay?.filesystem ?? {}))
    await new Promise((resolve) => setImmediate(resolve))
    const tmp = process.env.CLAUDE_CODE_TMPDIR || process.env.CLAUDE_TMPDIR || '/tmp/claude'
    return { argv: [shell, '-c', 'export TMPDIR=' + JSON.stringify(tmp) + '\\n' + command] }
  },
  async reset() { config = null },
}
export function getApplySeccompBinaryPath() { return null }
export function getJavaProxyAgentJarPath() { return null }
`

const RELAY_AGENT =
  "process.stdout.write(`tmp:${String(process.env.TMPDIR === process.env.TMP && process.env.TMP === process.env.CLAUDE_CODE_TMPDIR)} env:${String(!process.env.COPSE_ACP_SESSION_HOST_REQUEST && !process.env.ELECTRON_RUN_AS_NODE && process.env.AGENT_SETTING === 'kept')}\\n`); process.stdin.on('data', chunk => process.stdout.write('agent:' + chunk.toString()))"

function spawnWorker(
  workerPath: string,
  cwd: string,
  agentScript = RELAY_AGENT,
  extra: {
    env?: Record<string, string>
    config?: Record<string, unknown>
    request?: ReturnType<typeof acpSessionHostRequest>
  } = {},
): ChildProcess {
  return spawn(process.execPath, [workerPath], {
    cwd,
    env: {
      ...process.env,
      ...extra.env,
      ELECTRON_RUN_AS_NODE: '1',
      [ACP_SESSION_HOST_REQUEST_ENV]: JSON.stringify(
        extra.request ?? {
          config: {
            command: process.execPath,
            args: ['-e', agentScript],
            env: { AGENT_SETTING: 'kept' },
            cwd,
            sandbox: { allowedDomains: ['api.example'] },
            ...extra.config,
          },
          allowLocalhost: true,
        },
      ),
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    detached: true,
  })
}

function initLinkedWorktree(primary: string, checkout: string): void {
  mkdirSync(primary)
  const git = (...args: string[]): string =>
    execFileSync(
      'git',
      [
        '-C',
        primary,
        '-c',
        'user.name=Copse Test',
        '-c',
        'user.email=test@example.test',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { encoding: 'utf8' },
    )
  git('init', '-q')
  git('commit', '-qm', 'fixture', '--allow-empty')
  git('worktree', 'add', '-qb', 'agent-fixture', checkout)
}

/** Whether an ASRT `allowRead` list grants `path`, literally or through a `/**` entry. */
function grantsRead(allowRead: readonly string[], path: string): boolean {
  return allowRead.some((entry) => {
    if (entry === path) return true
    if (!entry.endsWith('/**')) return false
    const dir = entry.slice(0, -'/**'.length)
    return path === dir || path.startsWith(`${dir}${sep}`)
  })
}

function waitForReady(child: ChildProcess): Promise<AcpSessionHostMessage[]> {
  return new Promise((resolve, reject) => {
    const messages: AcpSessionHostMessage[] = []
    const timer = setTimeout(() => {
      reject(new Error('session host did not become ready'))
    }, 5_000)
    child.on('message', (message: AcpSessionHostMessage) => {
      messages.push(message)
      if (message.type === 'error') {
        clearTimeout(timer)
        reject(new Error(message.error))
      } else if (message.type === 'ready') {
        clearTimeout(timer)
        resolve(messages)
      }
    })
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      reject(new Error(`session host exited before ready: ${String(code)}`))
    })
  })
}

function waitForStdout(child: ChildProcess, expected: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = ''
    const timer = setTimeout(() => {
      reject(new Error(`session host produced: ${stdout}`))
    }, 5_000)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (stdout.includes(expected)) {
        clearTimeout(timer)
        resolve(stdout)
      }
    })
  })
}

describe('ACP session host worker', () => {
  it('gives real hosted agents the same private thread scratch as native execution', async (t) => {
    if (process.platform === 'win32') {
      t.skip('no project OS sandbox on Windows')
      return
    }
    const dir = realpathSync.native(makeBundleDir('thread-scratch-'))
    const checkout = join(dir, 'checkout')
    mkdirSync(checkout)
    const store = join(dir, 'profile', 'workspace')
    const previousStore = process.env['COPSE_WORKSPACE_DIR']
    process.env['COPSE_WORKSPACE_DIR'] = store
    const children: ChildProcess[] = []
    try {
      await initProjectSandbox()
      if (!isProjectSandboxEnabled()) {
        t.skip('ASRT unavailable; real session-host containment requires a capable host')
        return
      }
      const worker = bundleWorker(dir)
      const threads = ['hosted-thread-a', 'hosted-thread-b']
      const scratch = threads.map((thread) =>
        runWithActiveRunIdentity(thread, ensureWorkspaceTmpDir),
      )
      assert.notEqual(scratch[0], scratch[1])
      for (const [index, thread] of threads.entries()) {
        const own = scratch[index] ?? ''
        const other = scratch[1 - index] ?? ''
        const forbidden = join(other, 'forbidden.txt')
        // Prove the host path exists and is writable. A sandbox can hide it
        // instead of returning a permission errno; no forbidden file may appear.
        writeFileSync(join(other, 'host-control.txt'), 'ready')
        assert.equal(existsSync(forbidden), false)
        const script = `const fs = require('node:fs'); const path = require('node:path'); fs.writeFileSync(path.join(process.env.TMPDIR, 'own.txt'), 'ok'); let denied = false; let code = 'none'; try { fs.writeFileSync(${JSON.stringify(forbidden)}, 'escape') } catch (error) { code = String(error.code); denied = ['EPERM','EACCES','EROFS','ENOENT'].includes(code) }; console.log('scratch:' + process.env.TMPDIR + ' denied:' + denied + ' code:' + code); process.stdin.resume(); process.stdin.on('end', () => process.exit(0))`
        const request = runWithActiveRunIdentity(thread, () =>
          acpSessionHostRequest({
            command: process.execPath,
            args: ['-e', script],
            cwd: checkout,
            env: { TMPDIR: '/unassigned/environment' },
            sandbox: { allowedDomains: [] },
          }),
        )
        const child = spawnWorker(worker, checkout, script, {
          request,
          env: { COPSE_DIR: join(dir, 'profile') },
        })
        children.push(child)
        const output = waitForStdout(child, 'denied:')
        await waitForReady(child)
        const stdout = await output
        t.diagnostic(`Cross-thread write errno: ${stdout.match(/ code:([A-Z]+)/)?.[1] ?? 'none'}`)
        assert.ok(stdout.includes(`scratch:${own} denied:true`), stdout)
        assert.equal(readFileSync(join(own, 'own.txt'), 'utf8'), 'ok')
        assert.equal(existsSync(forbidden), false)
        const native = await runWithActiveRunIdentity(thread, () =>
          spawnInProjectSandbox('/bin/sh', ['-c', 'printf "%s" "$TMPDIR"'], {
            cwd: checkout,
            stdio: 'pipe',
            requireSandbox: true,
            executionTarget: { kind: 'local' },
          }),
        )
        let nativeOutput = ''
        native.stdout?.on('data', (chunk: Buffer) => {
          nativeOutput += chunk.toString()
        })
        const exit = await once(native, 'close')
        const code: unknown = exit[0]
        afterSandboxedCommand()
        assert.equal(code, 0)
        assert.equal(nativeOutput, own)
      }
    } finally {
      await Promise.all(children.map((child) => shutdownAcpChild(child)))
      await shutdownProjectSandbox()
      if (previousStore === undefined) delete process.env['COPSE_WORKSPACE_DIR']
      else process.env['COPSE_WORKSPACE_DIR'] = previousStore
    }
  })

  it('bundles free of electron and node-pty', () => {
    const dir = makeBundleDir('bundle-')
    const outfile = bundleWorker(dir)
    const code = readFileSync(outfile, 'utf8')
    assert.equal(/require\(["']node-pty["']\)/.test(code), false)
    assert.equal(/require\(["']electron["']\)/.test(code), false)
  })

  it('carries scoped linked worktree reads into the standalone agent host', async () => {
    const dir = realpathSync.native(makeBundleDir('linked-git-'))
    const primary = join(dir, 'primary')
    const checkout = join(dir, 'worktree')
    initLinkedWorktree(primary, checkout)
    const registration = await registerInternalWorkspaceRoot(checkout)
    const stub = join(dir, 'sandbox-runtime-stub.mjs')
    writeFileSync(stub, SANDBOX_RUNTIME_STUB)
    const capture = join(dir, 'filesystem.json')
    const config = { command: process.execPath, args: ['-e', RELAY_AGENT], cwd: checkout }
    assert.equal(acpSessionHostRequest(config).worktree, undefined)
    assert.equal(
      acpSessionHostRequest({
        ...config,
        sandbox: { allowedDomains: [] },
        sshTarget: { hostId: 'fixture', remoteRoot: '/fixture' },
      }).worktree,
      undefined,
    )
    const request = acpSessionHostRequest({
      ...config,
      sandbox: { allowedDomains: [] },
      sshTarget: null,
    })
    const child = spawnWorker(bundleWorker(dir, stub), checkout, RELAY_AGENT, {
      request,
      env: { COPSE_DIR: join(dir, 'profile'), COPSE_TEST_FILESYSTEM_CAPTURE: capture },
    })
    try {
      await waitForReady(child)
      const filesystem = parseJsonUnknown(readFileSync(capture, 'utf8'))
      assert.ok(isRecord(filesystem))
      const allowRead = expectStringArray(filesystem['allowRead'])
      const allowWrite = expectStringArray(filesystem['allowWrite'])
      const denyWrite = expectStringArray(filesystem['denyWrite'])
      assert.ok(grantsRead(allowRead, join(registration.gitDir, 'HEAD')))
      assert.ok(grantsRead(allowRead, join(registration.commonGitDir, 'objects')))
      assert.ok(!grantsRead(allowRead, primary))
      assert.ok(!grantsRead(allowWrite, registration.gitDir))
      assert.ok(!grantsRead(allowWrite, join(registration.commonGitDir, 'refs')))
      assert.ok(grantsRead(denyWrite, join(checkout, '.git')))
    } finally {
      await shutdownAcpChild(child)
      unregisterInternalWorkspaceRoot(checkout)
    }
  })

  it('refuses a stale linked-worktree identity before creating an agent sandbox', async () => {
    const dir = realpathSync.native(makeBundleDir('stale-linked-git-'))
    const primary = join(dir, 'primary')
    const checkout = join(dir, 'worktree')
    initLinkedWorktree(primary, checkout)
    await registerInternalWorkspaceRoot(checkout)
    let child: ChildProcess | undefined
    try {
      const stub = join(dir, 'sandbox-runtime-stub.mjs')
      writeFileSync(stub, SANDBOX_RUNTIME_STUB)
      const capture = join(dir, 'filesystem.json')
      const request = acpSessionHostRequest({
        command: process.execPath,
        args: ['-e', RELAY_AGENT],
        cwd: checkout,
        sandbox: { allowedDomains: [] },
        sshTarget: null,
      })
      assert.ok(request.worktree)
      // An inert, stale expectation exercises revalidation without altering Git metadata.
      const stale = { ...request.worktree, gitDir: join(dir, 'retired-fixture-metadata') }
      child = spawnWorker(bundleWorker(dir, stub), checkout, RELAY_AGENT, {
        request: { ...request, worktree: stale },
        env: { COPSE_DIR: join(dir, 'profile'), COPSE_TEST_FILESYSTEM_CAPTURE: capture },
      })
      const closed = once(child, 'close')
      await assert.rejects(waitForReady(child), /registered Git worktree changed/)
      assert.equal((await closed)[0], 1)
      assert.equal(existsSync(capture), false)
    } finally {
      if (child) await shutdownAcpChild(child)
      unregisterInternalWorkspaceRoot(checkout)
    }
  })

  it('runs normal Git status inside a hosted linked checkout with a separate Git directory', async (t) => {
    if (process.platform !== 'darwin') {
      t.skip('this regression exercises the macOS home read deny')
      return
    }

    const dir = realpathSync.native(mkdtempSync(join(homedir(), '.copse-test-linked-git-')))
    const bundleDir = makeBundleDir('linked-git-live-')
    const primary = join(dir, 'primary')
    const checkout = join(dir, 'worktree')
    let child: ChildProcess | undefined
    try {
      await initProjectSandbox()
      if (!isProjectSandboxEnabled()) {
        t.skip('real session-host containment requires a capable host')
        return
      }
      mkdirSync(primary)
      const git = (...args: string[]): Buffer =>
        execFileSync('/usr/bin/git', [
          '-C',
          primary,
          '-c',
          'user.name=Copse Test',
          '-c',
          'user.email=test@example.test',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ])
      git('init', '-q')
      git('commit', '-qm', 'fixture', '--allow-empty')
      git('worktree', 'add', '-qb', 'agent-fixture', checkout)
      const sibling = join(dir, 'sibling')
      git('worktree', 'add', '-qb', 'sibling-fixture', sibling)
      const outside = [join(primary, 'primary.txt'), join(sibling, 'sibling.txt')]
      for (const path of outside) writeFileSync(path, 'not in the registered checkout')
      // The linked checkout alone is not authority: main has to register it.
      assert.equal(
        acpSessionHostRequest({
          command: process.execPath,
          args: [],
          cwd: checkout,
          sandbox: { allowedDomains: [] },
        }).worktree,
        undefined,
      )
      const registration = await registerInternalWorkspaceRoot(checkout)
      const index = join(registration.gitDir, 'index')
      const before = readFileSync(index)
      writeFileSync(join(checkout, 'status-marker.txt'), 'fixture')
      const script = [
        "const {execFileSync,spawnSync} = require('node:child_process')",
        "process.stdout.write(execFileSync('/usr/bin/git', ['status', '--short'], {encoding: 'utf8'}))",
        "const fs = require('node:fs')",
        `const outside = ${JSON.stringify(outside)}`,
        "const denied = outside.every(path => { try { fs.readFileSync(path); return false } catch (err) { return ['EPERM', 'EACCES'].includes(err.code) } })",
        "console.log('primary and sibling reads blocked:' + denied)",
        "const staged=spawnSync('/usr/bin/git', ['add', 'status-marker.txt'])",
        "console.log('metadata write blocked:' + (staged.status !== 0 && staged.status !== null))",
        'process.stdin.resume()',
      ].join(';')
      const request = acpSessionHostRequest({
        command: process.execPath,
        args: ['-e', script],
        cwd: checkout,
        sandbox: { allowedDomains: [] },
      })
      child = spawnWorker(bundleWorker(bundleDir), checkout, script, {
        request,
        env: { COPSE_DIR: join(bundleDir, 'profile') },
      })
      const output = waitForStdout(child, 'metadata write blocked:true')
      const [, stdout] = await Promise.all([waitForReady(child), output])
      assert.match(stdout, /\?\? status-marker\.txt/)
      assert.match(stdout, /primary and sibling reads blocked:true/)
      assert.deepEqual(readFileSync(index), before)
    } finally {
      if (child) await shutdownAcpChild(child)
      await shutdownProjectSandbox()
      unregisterInternalWorkspaceRoot(checkout)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('relays agent stdio without widening the parent process network scope', async () => {
    const dir = makeBundleDir('relay-')
    const stub = join(dir, 'sandbox-runtime-stub.mjs')
    writeFileSync(stub, SANDBOX_RUNTIME_STUB)
    const child = spawnWorker(bundleWorker(dir, stub), dir)
    try {
      const messages = await waitForReady(child)
      assert.deepEqual(activeSandboxNetworkScopeLabels(), [])
      assert.ok(
        messages.some(
          (message) => message.type === 'network-denial' && message.host === 'blocked.example',
        ),
      )
      // The agent's temp variables all agree, ASRT's baked TMPDIR included (#4149).
      assert.match(await waitForStdout(child, 'env:true'), /tmp:true env:true/)
      const output = waitForStdout(child, 'agent:hello')
      child.stdin?.write('hello\n')
      assert.match(await output, /agent:hello/)
    } finally {
      child.kill('SIGTERM')
    }
  })

  it("mounts only the chat-store roots the main process resolved for the agent's thread", async () => {
    const dir = realpathSync.native(makeBundleDir('chat-roots-'))
    const stub = join(dir, 'sandbox-runtime-stub.mjs')
    writeFileSync(stub, SANDBOX_RUNTIME_STUB)
    const worker = bundleWorker(dir, stub)
    // A real chat store under an isolated COPSE_DIR: this thread, a sibling
    // thread in the same project, and a thread in another project.
    const profile = join(dir, 'profile')
    const store = join(profile, 'workspace')
    const own = join(store, 'project', 'own')
    const [ownMeta = '', siblingMeta = '', otherProjectMeta = ''] = [
      own,
      join(store, 'project', 'sibling'),
      join(store, 'other-project', 'thread'),
    ].map((thread) => {
      mkdirSync(thread, { recursive: true })
      writeFileSync(join(thread, 'meta.json'), '{}')
      return join(thread, 'meta.json')
    })
    const cwd = join(dir, 'checkout')
    mkdirSync(cwd)
    // The host has no active run. Before the roots were carried, it resolved
    // that as the whole store and every hosted agent could read every thread.
    const cases = [
      { label: 'unresolved', config: {}, own: false },
      { label: 'own-thread', config: { chatReadRoots: [own] }, own: true },
      { label: 'malformed', config: { chatReadRoots: [store, 3] }, own: false },
    ]
    for (const testCase of cases) {
      const capture = join(dir, `${testCase.label}-allow-read.json`)
      const child = spawnWorker(worker, cwd, RELAY_AGENT, {
        env: { COPSE_DIR: profile, COPSE_TEST_OVERLAY_CAPTURE: capture },
        config: testCase.config,
      })
      try {
        await waitForReady(child)
        const allowRead = expectStringArray(parseJsonUnknown(readFileSync(capture, 'utf8')))
        assert.equal(grantsRead(allowRead, ownMeta), testCase.own, testCase.label)
        assert.equal(grantsRead(allowRead, siblingMeta), false, testCase.label)
        assert.equal(grantsRead(allowRead, otherProjectMeta), false, testCase.label)
      } finally {
        child.kill('SIGTERM')
      }
    }
  })

  it('forwards stdin EOF and lets the agent exit on its own before any signal', async () => {
    const dir = makeBundleDir('eof-')
    const stub = join(dir, 'sandbox-runtime-stub.mjs')
    writeFileSync(stub, SANDBOX_RUNTIME_STUB)
    // Exit 7 on EOF, 9 on SIGTERM: the host exits with the agent's code.
    const agent =
      "process.on('SIGTERM', () => process.exit(9)); process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => process.exit(7), 100)); process.stdout.write('up\\n')"
    const child = spawnWorker(bundleWorker(dir, stub), dir, agent)
    try {
      await waitForReady(child)
      await waitForStdout(child, 'up')
      const exited = once(child, 'exit')
      child.stdin?.end()
      const exit = await exited
      const code: unknown = exit[0]
      assert.equal(code, 7)
    } finally {
      child.kill('SIGTERM')
    }
  })

  it('does not start an agent when initialization reports protection disabled', async () => {
    const dir = makeBundleDir('disabled-')
    const enabledStub = 'isSandboxingEnabled() { return config !== null }'
    assert.ok(SANDBOX_RUNTIME_STUB.includes(enabledStub))
    const stub = join(dir, 'sandbox-runtime-disabled.mjs')
    writeFileSync(
      stub,
      SANDBOX_RUNTIME_STUB.replace(enabledStub, 'isSandboxingEnabled() { return false }'),
    )
    const child = spawnWorker(
      bundleWorker(dir, stub),
      dir,
      "require('node:fs').writeFileSync('spawned', 'yes')",
    )
    const messages: AcpSessionHostMessage[] = []
    child.on('message', (message: AcpSessionHostMessage) => messages.push(message))
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5_000)
    try {
      const exit = await once(child, 'exit')
      const code: unknown = exit[0]
      assert.equal(code, 1)
      assert.ok(
        messages.some(
          (message) =>
            message.type === 'error' &&
            message.error.includes('Workspace protection did not start'),
        ),
      )
      assert.equal(existsSync(join(dir, 'spawned')), false)
    } finally {
      clearTimeout(timeout)
      child.kill('SIGKILL')
    }
  })
})

describe('parseSessionHostRequest', () => {
  it('carries only the main-owned thread identity, independent of agent environment text', () => {
    const request = runWithActiveRunIdentity('assigned-thread', () =>
      acpSessionHostRequest({
        command: 'agent',
        cwd: '/workspace',
        sandbox: { allowedDomains: [] },
        env: { COPSE_THREAD_ID: 'unassigned-thread', TMPDIR: '/unassigned/environment' },
      }),
    )
    assert.equal(parseSessionHostRequest(JSON.stringify(request))?.threadId, 'assigned-thread')
    assert.equal(
      parseSessionHostRequest(JSON.stringify({ config: request.config }))?.threadId,
      undefined,
    )
    for (const threadId of ['', '../outside', '/outside', 3, null, 'x'.repeat(129)]) {
      assert.equal(
        parseSessionHostRequest(JSON.stringify({ ...request, threadId }))?.threadId,
        undefined,
      )
    }
  })

  it('preserves an explicit trustd grant and rejects truthy non-boolean values', () => {
    for (const value of [true, false, 'true', 1, null]) {
      const request = parseSessionHostRequest(
        JSON.stringify({
          config: {
            command: 'codex-acp',
            cwd: '/workspace',
            sandbox: { allowedDomains: ['chatgpt.com'], allowMacOsTrustd: value },
          },
        }),
      )
      assert.equal(request?.config.sandbox?.allowMacOsTrustd, value === true ? true : undefined)
    }
  })

  it('carries every confinement field the overlay reads across to the host', () => {
    const config = {
      command: 'claude-agent-acp',
      cwd: '/workspace',
      sandbox: {
        allowedDomains: ['api.anthropic.com'],
        homeDirs: ['.claude'],
        scratchPaths: ['/tmp/claude-${uid}'],
        allowMacOsTrustd: true,
        allowMacOsKeychain: true,
      },
      readonlyCheckout: true,
      stateDir: '/profile/workspace/p/t/acp-agent-config/claude-acp',
      chatReadRoots: ['/profile/workspace/p/t'],
      nativeBridge: { url: 'http://127.0.0.1:1/mcp', token: 'x', serverName: 'copse-k3v9x2mq' },
      model: 'not-a-spawn-field',
    }
    const request = parseSessionHostRequest(JSON.stringify(acpSessionHostRequest(config)))
    assert.deepEqual(request, {
      config: {
        command: config.command,
        cwd: config.cwd,
        sandbox: config.sandbox,
        readonlyCheckout: true,
        stateDir: config.stateDir,
        chatReadRoots: config.chatReadRoots,
      },
      allowLocalhost: true,
    })
    for (const stateDir of ['', 3, null]) {
      const parsed = parseSessionHostRequest(
        JSON.stringify({
          config: { command: 'a', cwd: '/w', sandbox: { allowedDomains: [] }, stateDir },
        }),
      )
      assert.equal(parsed?.config.stateDir, undefined)
    }
  })

  it('carries a read-only checkout across to the host, and only when it is exactly true', () => {
    for (const value of [true, false, 'true', 1, null]) {
      const request = parseSessionHostRequest(
        JSON.stringify({
          config: {
            command: 'codex-acp',
            cwd: '/workspace',
            sandbox: { allowedDomains: ['chatgpt.com'] },
            readonlyCheckout: value,
          },
        }),
      )
      assert.equal(request?.config.readonlyCheckout, value === true ? true : undefined)
    }
  })

  it("carries the thread's chat read roots, dropping a malformed list", () => {
    const parse = (chatReadRoots: unknown): string[] | undefined =>
      parseSessionHostRequest(
        JSON.stringify({
          config: {
            command: 'codex-acp',
            cwd: '/workspace',
            sandbox: { allowedDomains: ['chatgpt.com'] },
            chatReadRoots,
          },
        }),
      )?.config.chatReadRoots
    assert.deepEqual(parse(['/store/project/own', '/store/project/parent']), [
      '/store/project/own',
      '/store/project/parent',
    ])
    assert.deepEqual(parse([]), [])
    for (const malformed of [undefined, null, '/store', ['/store', 3], { 0: '/store' }]) {
      assert.equal(parse(malformed), undefined)
    }
  })

  it('decodes only the spawn and confinement fields', () => {
    assert.deepEqual(
      parseSessionHostRequest(
        JSON.stringify({
          config: {
            command: 'agent',
            args: ['acp'],
            env: { TOKEN: 'configured', IGNORED: 3 },
            cwd: '/workspace',
            sandbox: {
              allowedDomains: ['api.example'],
              homeDirs: ['.agent'],
              scratchPaths: ['/tmp/agent-${uid}'],
            },
            model: 'not-a-spawn-field',
          },
          allowLocalhost: true,
        }),
      ),
      {
        config: {
          command: 'agent',
          args: ['acp'],
          env: { TOKEN: 'configured' },
          cwd: '/workspace',
          sandbox: {
            allowedDomains: ['api.example'],
            homeDirs: ['.agent'],
            scratchPaths: ['/tmp/agent-${uid}'],
          },
        },
        allowLocalhost: true,
      },
    )
  })

  it('fails closed when command, cwd, or sandbox is malformed', () => {
    assert.equal(parseSessionHostRequest('not json'), null)
    assert.equal(
      parseSessionHostRequest(JSON.stringify({ config: { command: 'agent', cwd: '/workspace' } })),
      null,
    )
    assert.equal(
      parseSessionHostRequest(
        JSON.stringify({
          config: { command: 'agent', cwd: '/workspace', sandbox: { allowedDomains: [3] } },
        }),
      ),
      null,
    )
  })
})
