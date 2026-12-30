import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { spawnPtyInProjectSandbox } from './project-sandbox/index.ts'
import { loadProjectThreads, saveProjectThread } from './services/thread-store.ts'
import { nonEmptyStringOr } from '@shared/unknown-value.ts'
import type { ArchiveEntry } from './services/ssh-worker/ssh-worker-package.ts'

/** Hard deadline for the packaged PTY marker to appear. */
const PTY_SMOKE_TIMEOUT_MS = 15_000
/** Delay before the first write so a cold login shell can attach under CI load. */
const PTY_SMOKE_WRITE_DELAY_MS = 500
/**
 * Grace after `onExit` before deciding the stream is done. node-pty can deliver
 * the final `onData` after `onExit` under CI load.
 */
const PTY_SMOKE_EXIT_GRACE_MS = 500
/** How much trailing PTY output a failed smoke test reports. */
const PTY_SMOKE_OUTPUT_TAIL_CHARS = 500

export type PtySmokeExitDecision =
  | { action: 'resolve' }
  | { action: 'reject'; message: string }
  | { action: 'wait' }

/**
 * Pure settlement rule used after the PTY process exits.
 *
 * - Marker seen → success.
 * - Non-zero exit without marker → fail immediately.
 * - Clean exit without marker → keep waiting for late `onData` (or the outer
 *   timeout). Resolving empty output here is what raced under CI load and
 *   surfaced as "did not receive its command output".
 */
export function decidePtySmokeAfterExit(opts: {
  output: string
  marker: string
  exitCode: number
}): PtySmokeExitDecision {
  if (opts.output.includes(opts.marker)) return { action: 'resolve' }
  if (opts.exitCode !== 0) {
    // The shell's own words (a sandbox wrapper error, a missing binary) are the
    // only clue a release runner leaves, so carry the tail of them along.
    const tail = opts.output.trim().slice(-PTY_SMOKE_OUTPUT_TAIL_CHARS)
    return {
      action: 'reject',
      message: `Packaged PTY smoke test exited ${String(opts.exitCode)}${tail ? `: ${tail}` : ''}`,
    }
  }
  return { action: 'wait' }
}

/**
 * Exercise the two runtime facilities that are easy to miss in a packaged app:
 * the native node-pty binding and the filesystem-native thread store. This is
 * deliberately a command-line mode rather than renderer automation so the
 * release job can run it against the signed .app before publication.
 */
export async function runReleaseSmokeTest(): Promise<void> {
  await smokeTestPty()
  await smokeTestThreadPersistence()
}

/** The same archive runs on either Linux host architecture, regardless of the desktop's. */
export function requireSshLinuxSandboxHelpers(entries: readonly ArchiveEntry[]): void {
  for (const arch of ['arm64', 'x64']) {
    const path = `node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/${arch}/apply-seccomp`
    if (
      !entries.some(
        (entry) => entry.path === path && entry.data.length > 0 && (entry.mode & 0o100) !== 0,
      )
    ) {
      throw new Error(`Packaged SSH archive has no executable Linux ${arch} sandbox helper`)
    }
  }
}

/**
 * Exercise the assets from the signed/installed app, not from a source tree.
 * In particular a missing standalone worker is invisible to a main-process
 * parse check. This is a startup/staging smoke, not a complete agent turn.
 */
export async function runReleaseAssetSmoke(): Promise<void> {
  const [
    { loadPageAssets },
    { loadRemoteAssets },
    { buildSshWorkerPackage, readArchive, SSH_WORKER_BUNDLE },
    { stageWorkerBuildContext, workerBuildFingerprint },
  ] = await Promise.all([
    import('./services/mobile/page-assets.ts'),
    import('./services/mobile/remote-assets.ts'),
    import('./services/ssh-worker/ssh-worker-package.ts'),
    import('./services/container-runtime/thread-container.ts'),
  ])
  const mobileRoot = join(__dirname, '../mobile')
  const mobile = await loadPageAssets(mobileRoot)
  const remote = await loadRemoteAssets(join(mobileRoot, 'remote'))
  for (const [assets, prefix] of [
    [mobile, '/'],
    [remote, '/remote/'],
  ] as const) {
    const frame = assets.get(`${prefix}mermaid-frame.html`)
    if (!assets.get(prefix) || !frame?.body.includes(Buffer.from("script-src 'sha256-"))) {
      throw new Error(`Packaged mobile document or isolated diagram missing: ${prefix}`)
    }
  }
  const ssh = await buildSshWorkerPackage()
  const entries = readArchive(ssh.archive)
  if (!entries.some((entry) => entry.path === SSH_WORKER_BUNDLE && entry.data.length > 0)) {
    throw new Error('Packaged SSH archive has no executable worker')
  }
  if (
    !entries.some(
      (entry) => entry.path === 'node_modules/@anthropic-ai/sandbox-runtime/package.json',
    )
  ) {
    throw new Error('Packaged SSH archive has no sandbox runtime')
  }
  requireSshLinuxSandboxHelpers(entries)
  // Exercise the real context contents and fingerprint without an engine or image pull.
  const context = await mkdtemp(join(tmpdir(), 'copse-container-release-smoke-'))
  try {
    await stageWorkerBuildContext(context)
    const [worker, sandbox] = await Promise.all([
      stat(join(context, 'worker.cjs')),
      stat(join(context, 'node_modules', '@anthropic-ai', 'sandbox-runtime', 'package.json')),
    ])
    if (worker.size === 0 || sandbox.size === 0) {
      throw new Error('Packaged container context has no worker or sandbox runtime')
    }
    workerBuildFingerprint()
  } finally {
    await rm(context, { recursive: true, force: true })
  }

  for (const [file, usage] of [
    ['turn-host.js', 'usage: turn-host'],
    ['turn-worker.js', 'usage: turn-worker'],
  ] as const) {
    const child = spawnSync(process.execPath, [join(__dirname, file)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 30_000,
    })
    if (child.error) throw child.error
    // No args intentionally: the process must load under the actual packaged
    // Node runtime and reach argument validation without opening a profile.
    if (child.status !== 1 || !child.stderr.includes(usage)) {
      throw new Error(`Packaged ${file} failed startup: ${child.stderr.slice(-1000)}`)
    }
  }
  console.log('[release-smoke] mobile assets and standalone worker staging/startup passed')
}

async function smokeTestPty(): Promise<void> {
  const shell = nonEmptyStringOr(process.env['SHELL'], '/bin/bash')
  const marker = 'copse-release-smoke-pty'
  const child = await spawnPtyInProjectSandbox(shell, {
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    env: process.env,
  })
  const output = await new Promise<string>((resolve, reject) => {
    let data = ''
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(() => {
        reject(new Error('Packaged PTY smoke test timed out'))
      })
    }, PTY_SMOKE_TIMEOUT_MS)
    // Wait for onExit before settling even after the marker arrives. Resolving
    // while node-pty is still tearing down can leave its helper process alive.
    child.onData((chunk) => {
      data += chunk
    })
    child.onExit(({ exitCode }) => {
      setTimeout(() => {
        const decision = decidePtySmokeAfterExit({
          output: data,
          marker,
          exitCode,
        })
        if (decision.action === 'resolve') {
          finish(() => {
            resolve(data)
          })
          return
        }
        if (decision.action === 'reject') {
          finish(() => {
            reject(new Error(decision.message))
          })
        }
        // `wait`: leave the outer timeout as the deadline for late onData.
      }, PTY_SMOKE_EXIT_GRACE_MS)
    })
    setTimeout(() => {
      child.write(`printf '${marker}\n'; exit\n`)
    }, PTY_SMOKE_WRITE_DELAY_MS)
  })
  if (!output.includes(marker)) {
    throw new Error('Packaged PTY smoke test did not receive its command output')
  }
}

async function smokeTestThreadPersistence(): Promise<void> {
  const projectId = 'release-smoke-project'
  const threadId = 'release-smoke-thread'
  const now = Date.now()
  await saveProjectThread(projectId, {
    id: threadId,
    title: 'Release smoke test',
    status: 'idle',
    messages: [
      {
        id: 'release-smoke-message',
        role: 'user',
        content: 'thread persistence verified',
        toolCalls: [],
        createdAt: now,
      },
    ],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: now,
    updatedAt: now,
  })
  const saved = await loadProjectThreads(projectId)
  const thread = saved.find((candidate) => candidate.id === threadId)
  if (thread?.messages[0]?.content !== 'thread persistence verified') {
    throw new Error('Packaged thread persistence smoke test did not round-trip the thread')
  }
}
