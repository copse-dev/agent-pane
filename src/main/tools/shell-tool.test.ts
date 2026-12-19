import { afterEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  COMMAND_OUTPUT_MAX_BYTES,
  COMMAND_OUTPUT_TRUNCATED_MARKER,
} from '../services/exec/subprocess-output-cap.ts'
import { SandboxManager } from '@anthropic-ai/sandbox-runtime'
import { AUTO_APPROVAL_LEVEL_SETTING } from '@shared/auto-approval.ts'
import { setProjectSandboxEnabled } from '../project-sandbox/enabled.ts'
import { runWithActiveRunIdentity } from '../services/active-run-identity.ts'
import { setApprovalHandler, type ApprovalRequest } from '../services/approval.ts'
import { clearGitRemotesCache } from '../services/security/git-remotes.ts'
import {
  activateGuardedYoloForRun,
  armGuardedYolo,
  disableGuardedYolo,
} from '../services/security/guarded-yolo.ts'
import {
  GUARDED_YOLO_CONTAIN_FIRST_SETTING,
  shellReadGrantTargets,
} from '../services/security/command-routing-config.ts'
import { setWorkspaceTrusted } from '../services/security/workspace-trust.ts'
import { deleteSetting, setSetting } from '../services/storage/settings.ts'
import { SANDBOX_READ_PROJECT_FOLDERS_SETTING } from '@shared/sandbox-read-access.ts'
import { reliesOnStandingReadRoots } from '../services/security/shell-scope.ts'
import { runWithWorkspaceRoot, setWorkspaceRootForTest } from '../services/workspace.ts'
import {
  runWithThreadExecutionContext,
  type ThreadExecutionContext,
} from '../services/thread-execution-context.ts'
import {
  RUN_SHELL_DEFAULT_TIMEOUT_MS,
  RUN_SHELL_MAX_TIMEOUT_MS,
  RUN_SHELL_MIN_TIMEOUT_MS,
  runShellTool,
} from './shell-tool.ts'

/** Parse just the `timeout_ms` field through the tool's real schema. */
function parseTimeout(timeout_ms: unknown): ReturnType<typeof runShellTool.parameters.safeParse> {
  return runShellTool.parameters.safeParse({ command: 'true', timeout_ms })
}

describe('run_shell timeout_ms schema (issue #785)', () => {
  it('defaults to the short foreground timeout when omitted', () => {
    const parsed = runShellTool.parameters.safeParse({ command: 'true' })
    assert.ok(parsed.success)
    assert.equal(parsed.data.timeout_ms, RUN_SHELL_DEFAULT_TIMEOUT_MS)
  })

  it('accepts the minimum timeout and rejects one millisecond below it', () => {
    assert.ok(parseTimeout(RUN_SHELL_MIN_TIMEOUT_MS).success)
    const tooSmall = parseTimeout(RUN_SHELL_MIN_TIMEOUT_MS - 1)
    assert.equal(tooSmall.success, false)
  })

  it('accepts the previous 5-minute cap and durations just beyond it', () => {
    // The old hard cap was 300_000ms; 300_001 used to fail. It must now pass so a
    // build that needs more than five minutes no longer burns turns (issue #785).
    assert.ok(parseTimeout(300_000).success)
    assert.ok(parseTimeout(300_001).success)
    assert.ok(parseTimeout(10 * 60 * 1000).success)
  })

  it('accepts exactly the new maximum', () => {
    assert.equal(RUN_SHELL_MAX_TIMEOUT_MS, 30 * 60 * 1000)
    assert.ok(parseTimeout(RUN_SHELL_MAX_TIMEOUT_MS).success)
  })

  it('rejects one millisecond over the maximum with an actionable message', () => {
    const overCap = parseTimeout(RUN_SHELL_MAX_TIMEOUT_MS + 1)
    assert.ok(!overCap.success)
    const message = overCap.error.issues.map((i) => i.message).join(' ')
    assert.match(message, new RegExp(String(RUN_SHELL_MAX_TIMEOUT_MS)))
    // Steers the caller to the background path instead of a longer foreground timeout.
    assert.match(message, /run_background/)
  })

  it('rejects a non-integer timeout', () => {
    assert.equal(parseTimeout(1500.5).success, false)
  })
})

describe('run_shell tool description (issue #785)', () => {
  it('advertises the background path for unbounded work', () => {
    assert.match(runShellTool.description, /run_background/)
  })
})

describe('run_shell tool description (issue #1714)', () => {
  it('says where commands run and steers away from an inferred absolute cd', () => {
    // Thread a47f13b5 lost several turns because nothing told the model that the
    // shell's cwd was the worktree, not the checkout it had inferred: it `cd`d
    // out of the sandbox, and every command after the `cd` failed with EPERM.
    assert.match(runShellTool.description, /working directory named in your system prompt/)
    assert.match(runShellTool.description, /do not `cd` to an absolute path you inferred/)
  })

  it('explains that worktree mode reaches the same files by another path', () => {
    // The model's own reasoning in that thread was "these may be different
    // checkouts". They were not.
    assert.match(runShellTool.description, /same files by a different path/)
  })
})

describe('run_shell tool description (issue #1436)', () => {
  it('limits reactive elevation to a sandbox-contained failure', () => {
    assert.match(runShellTool.description, /A sandbox-contained failure.*may be retried once/)
  })
})

describe('run_shell over-cap output', () => {
  const cleanups: Array<() => void | Promise<void>> = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  it('keeps the exit code, a mid-stream failure, and a dropped-bytes summary', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'copse-shell-cap-')))
    cleanups.push(async () => rm(root, { recursive: true, force: true }))
    cleanups.push(setWorkspaceRootForTest(root))
    await writeFile(
      join(root, 'noisy.mjs'),
      [
        'const line = (i) => `building target ${i} of the workspace, nothing to report\\n`',
        'for (let i = 0; i < 3000; i++) process.stdout.write(line(i))',
        "process.stdout.write('src/core/parse.ts:88:13 - error TS2345: bad argument\\n')",
        'for (let i = 3000; i < 6000; i++) process.stdout.write(line(i))',
        'process.exitCode = 3',
      ].join('\n'),
    )

    const command = `${JSON.stringify(process.execPath)} noisy.mjs`
    const signal = new AbortController().signal
    const context: ThreadExecutionContext = {
      projectId: 'shell-cap',
      threadId: 'shell-cap',
      projectRoot: root,
      root,
      checkoutMode: 'shared',
      branch: null,
    }
    const run = runWithThreadExecutionContext(context, async () =>
      runShellTool.execute({ command, timeout_ms: 30_000 }, signal),
    )
    await assert.rejects(run, (err: unknown) => {
      assert.ok(err instanceof Error)
      assert.ok(err.message.startsWith('Exited with code 3:\n'), 'exit code heads the result')
      assert.ok(err.message.includes(COMMAND_OUTPUT_TRUNCATED_MARKER.trim()))
      assert.ok(err.message.includes('\nsrc/core/parse.ts:88:13 - error TS2345: bad argument\n'))
      assert.match(
        err.message,
        /\[dropped \d+ bytes \(~\d+ lines\) from the middle; 1 error\/warning\/location line from that span kept below\. Re-run with a narrower command/,
      )
      assert.ok(err.message.includes('building target 5999 of the workspace'))
      assert.ok(Buffer.byteLength(err.message, 'utf8') <= COMMAND_OUTPUT_MAX_BYTES + 64)
      return true
    })
  })
})

describe('run_shell unsandboxed retry of a piped command (pipefail)', () => {
  const cleanups: Array<() => void | Promise<void>> = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  const SANDBOXED_OUTPUT = 'sandboxed attempt denied'

  /**
   * Run `command` on macOS-shaped state (pipefail is injected for pipelines)
   * with an active project sandbox whose attempt exits non-zero and records a
   * violation against the command that actually ran, so the runner-verified
   * retry is offered. Returns every approval prompt shown and the tool result.
   */
  async function runFailingSandboxedPipeline(
    command: string,
    violationLine = 'deny(1) network-outbound',
    level: 'read' | 'local-write' = 'read',
    prepare: (root: string) => Promise<void> = async () => {},
  ): Promise<{ prompts: ApprovalRequest[]; outcome: string }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'copse-shell-retry-')))
    cleanups.push(async () => rm(root, { recursive: true, force: true }))
    await prepare(root)
    await mkdir(join(root, '.git'))
    await writeFile(
      join(root, '.git', 'config'),
      '[remote "origin"]\n\turl = https://example.com/x.git\n',
    )
    clearGitRemotesCache()
    cleanups.push(clearGitRemotesCache)
    cleanups.push(setWorkspaceRootForTest(root))
    setWorkspaceTrusted(root, true)
    cleanups.push(() => {
      setWorkspaceTrusted(root, false)
    })
    await setSetting(AUTO_APPROVAL_LEVEL_SETTING, level)
    await setSetting('autoRunSandboxCommands', true)
    await setSetting('safetyClassifierEnabled', false)
    cleanups.push(async () => {
      await setSetting(AUTO_APPROVAL_LEVEL_SETTING, 'off')
    })

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    cleanups.push(() => {
      if (platform) Object.defineProperty(process, 'platform', platform)
    })

    const executed = `set -o pipefail\n${command}`
    // Violations belong to the attempt id the spawn attributed the executed
    // (pipefail) line with, never to the command text.
    const attempts = new Set<string>()
    mock.method(SandboxManager, 'isSandboxingEnabled', () => true)
    mock.method(SandboxManager, 'cleanupAfterCommand', () => undefined)
    mock.method(
      SandboxManager,
      'wrapWithSandboxArgv',
      (
        wrapped: string,
        ...rest: [unknown, unknown, unknown, unknown, { commandId?: string } | undefined]
      ) => {
        const commandId = rest[4]?.commandId
        if (wrapped === executed && commandId) attempts.add(commandId)
        return Promise.resolve({
          argv: ['/bin/sh', '-c', `echo '${SANDBOXED_OUTPUT}'; exit 1`],
          env: { ...process.env },
        })
      },
    )
    mock.method(
      SandboxManager.getSandboxViolationStore(),
      'getViolationsForCommand',
      (c: string) => (attempts.has(c) ? [{ line: violationLine, timestamp: new Date() }] : []),
    )
    setProjectSandboxEnabled(true)
    cleanups.push(() => {
      setProjectSandboxEnabled(false)
      mock.restoreAll()
    })

    const prompts: ApprovalRequest[] = []
    setApprovalHandler((request) => {
      prompts.push(request)
      return Promise.resolve({ approved: false, remember: false })
    })
    cleanups.push(() => {
      setApprovalHandler(null)
    })

    const context: ThreadExecutionContext = {
      projectId: 'shell-retry',
      threadId: 'shell-retry',
      projectRoot: root,
      root,
      checkoutMode: 'shared',
      branch: null,
    }
    const signal = new AbortController().signal
    const outcome = await runWithThreadExecutionContext(context, async () =>
      runShellTool.execute({ command, timeout_ms: 30_000 }, signal),
    ).then(
      (result) => (typeof result === 'string' ? result : result.result),
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    )
    return { prompts, outcome }
  }

  for (const [shape, violationLine] of [
    ['seatbelt', 'git(2) deny(1) network-outbound 140.82.121.4:22'],
    ['proxy', 'deny network-outbound github.com:443 (not in allowlist)'],
  ] as const) {
    it(`auto-approves a read-tier retry after a ${shape} network denial, judged on the raw command`, async () => {
      // `git fetch origin` alone is a read-tier shape, and a refused network
      // connection is the reach that shape is rated for. The retry used to be
      // judged on `set -o pipefail\n…`, which no tier recognises.
      const { prompts, outcome } = await runFailingSandboxedPipeline(
        'git fetch origin 2>&1 | tail -5',
        violationLine,
      )
      assert.deepEqual(
        prompts.map((p) => p.title),
        [],
      )
      assert.notEqual(outcome, 'User declined to run outside the sandbox.')
      // The retry replaced the sandboxed attempt's result.
      assert.ok(!outcome.includes(SANDBOXED_OUTPUT), outcome)
    })
  }

  it('asks before retrying a read-tier shape outside after a file write denial', async () => {
    // Not `git fetch`: a recognised network command runs network-scoped in its
    // own host (`network-scoped-shell.ts`), which this mocked wrapper never sees.
    const { prompts, outcome } = await runFailingSandboxedPipeline(
      'git status 2>&1 | tail -5',
      'git(2) deny(1) file-write-create /tmp/project/.git/hooks/x',
    )
    assert.equal(outcome, 'User declined to run outside the sandbox.')
    assert.deepEqual(
      prompts.map((p) => p.cause),
      ['shell-sandbox-retry'],
    )
  })

  it('asks before retrying a local-write shape outside after a network denial', async () => {
    // The local-write tier is on, so `git commit` would auto-approve at the
    // gate. Outside the sandbox its repository hooks run uncontained, and the
    // network denial says nothing about them, so only the read tier answers.
    const { prompts, outcome } = await runFailingSandboxedPipeline(
      'git commit -m wip 2>&1 | tail -5',
      'deny(1) network-outbound',
      'local-write',
    )
    assert.equal(outcome, 'User declined to run outside the sandbox.')
    assert.deepEqual(
      prompts.map((p) => p.cause),
      ['shell-sandbox-retry'],
    )
  })

  it('asks before retrying a local-write shape outside after a file write denial', async () => {
    const { prompts, outcome } = await runFailingSandboxedPipeline(
      'git commit -m wip 2>&1 | tail -5',
      'git(2) deny(1) file-write-create /tmp/project/.git/hooks/x',
      'local-write',
    )
    assert.equal(outcome, 'User declined to run outside the sandbox.')
    assert.deepEqual(
      prompts.map((p) => p.cause),
      ['shell-sandbox-retry'],
    )
  })

  it('offers no outside retry when the only denial was a refused read', async () => {
    // A red test run that also read an optional file under home (`~/.npmrc`)
    // failed for its own reasons: the refused read is not a sandbox block.
    const { prompts, outcome } = await runFailingSandboxedPipeline(
      'pnpm test 2>&1 | tail -5',
      'pnpm(5) deny(1) file-read-data /Users/someone/.npmrc',
    )
    assert.deepEqual(prompts, [])
    assert.ok(outcome.includes(SANDBOXED_OUTPUT), outcome)
  })

  it('asks before retrying a read that ran contained only because the project approved its folder', async () => {
    // The same read-tier network denial that is auto-approved above, but the
    // run was contained only because a project-approved folder counted as
    // contained: a read grant never answers the outside retry (#4532).
    const sibling = await realpath(await mkdtemp(join(tmpdir(), 'copse-shell-retry-sibling-')))
    cleanups.push(async () => rm(sibling, { recursive: true, force: true }))
    await writeFile(join(sibling, 'note.txt'), 'note')
    cleanups.push(async () => {
      await deleteSetting(SANDBOX_READ_PROJECT_FOLDERS_SETTING)
    })
    const command = `cat ${join(sibling, 'note.txt')} 2>&1 | tail -5`
    const { prompts, outcome } = await runFailingSandboxedPipeline(
      command,
      'cat(2) deny(1) network-outbound 140.82.121.4:443',
      'read',
      async (root) => {
        await setSetting(SANDBOX_READ_PROJECT_FOLDERS_SETTING, { [root]: [sibling] })
        assert.equal(
          runWithWorkspaceRoot(root, () => reliesOnStandingReadRoots(command, root)),
          true,
        )
      },
    )
    assert.equal(outcome, 'User declined to run outside the sandbox.')
    assert.deepEqual(
      prompts.map((p) => p.cause),
      ['shell-sandbox-retry'],
    )
  })

  it('shows the agent-authored command, without pipefail, when the retry prompts', async () => {
    const command = 'git fetch https://example.com/other.git 2>&1 | tail -5'
    const { prompts, outcome } = await runFailingSandboxedPipeline(command)
    assert.equal(outcome, 'User declined to run outside the sandbox.')
    assert.equal(prompts.length, 1)
    const [prompt] = prompts
    assert.ok(prompt)
    assert.equal(prompt.cause, 'shell-sandbox-retry')
    const text = [prompt.body, prompt.bodyAdvice ?? '', prompt.bodyFooter ?? ''].join('\n')
    assert.ok(text.includes(command), text)
    assert.ok(!text.includes('pipefail'), text)
  })
})

describe('run_shell with an outside-project read grant', () => {
  it('does not escape to the host when the read overlay fails to start under Guarded YOLO', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'copse-read-retry-')))
    const root = join(base, 'project')
    const secret = join(base, 'notes.txt')
    const threadId = 'read-retry'
    const restoreWorkspace = setWorkspaceRootForTest(root)
    await mkdir(root)
    await writeFile(secret, 'outside-only-content')
    setWorkspaceTrusted(root, true)
    await setSetting(AUTO_APPROVAL_LEVEL_SETTING, 'read')
    await setSetting('autoRunSandboxCommands', true)
    armGuardedYolo(threadId)
    activateGuardedYoloForRun(threadId)
    const prompts: ApprovalRequest[] = []
    setApprovalHandler((request) => {
      prompts.push(request)
      return Promise.resolve({ approved: false, remember: false })
    })
    mock.method(SandboxManager, 'isSandboxingEnabled', () => true)
    mock.method(SandboxManager, 'wrapWithSandboxArgv', () => {
      throw new Error('read overlay could not start')
    })
    setProjectSandboxEnabled(true)
    try {
      const context: ThreadExecutionContext = {
        projectId: threadId,
        threadId,
        projectRoot: root,
        root,
        checkoutMode: 'shared',
        branch: null,
      }
      const command = `cat ${secret}`
      const outcome = await Promise.resolve(
        runWithActiveRunIdentity(threadId, () =>
          runWithThreadExecutionContext(context, () =>
            runShellTool.execute({ command, timeout_ms: 30_000 }, new AbortController().signal),
          ),
        ),
      ).then(
        (result) => (typeof result === 'string' ? result : result.result),
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      assert.match(outcome, /read overlay could not start/)
      assert.doesNotMatch(outcome, /outside-only-content/)
      assert.deepEqual(prompts, [])
    } finally {
      setProjectSandboxEnabled(false)
      mock.restoreAll()
      setApprovalHandler(null)
      disableGuardedYolo(threadId)
      await setSetting(AUTO_APPROVAL_LEVEL_SETTING, 'off')
      setWorkspaceTrusted(root, false)
      restoreWorkspace()
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('run_shell under Guarded YOLO contain-first', () => {
  const cleanups: Array<() => void | Promise<void>> = []
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  const CONTAINED_OUTPUT = 'ran inside the project sandbox'

  /**
   * Run `command` in Guarded YOLO with an active project sandbox whose wrapped
   * attempt prints a marker and exits with `sandboxExit`, recording a runner
   * violation when it fails. Returns every prompt, the tool result and how many
   * times the sandbox wrapper ran.
   */
  async function runGuarded(
    command: string,
    opts: {
      containFirst: boolean
      sandboxExit: number
      expectsBlock?: boolean
      /** A trusted project with an `origin` remote and the `read` auto-approval level. */
      readAutoApproval?: boolean
      /** The sandbox wrap itself fails: runner evidence, not a reported violation. */
      wrapFails?: boolean
    },
  ): Promise<{ prompts: ApprovalRequest[]; outcome: string; wrapped: number; base: string }> {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'copse-contain-first-')))
    const root = join(base, 'project')
    await mkdir(root)
    cleanups.push(async () => rm(base, { recursive: true, force: true }))
    cleanups.push(setWorkspaceRootForTest(root))
    if (opts.readAutoApproval === true) {
      await mkdir(join(root, '.git'))
      await writeFile(
        join(root, '.git', 'config'),
        '[remote "origin"]\n\turl = https://example.com/x.git\n',
      )
      clearGitRemotesCache()
      cleanups.push(clearGitRemotesCache)
      setWorkspaceTrusted(root, true)
      cleanups.push(() => {
        setWorkspaceTrusted(root, false)
      })
      await setSetting(AUTO_APPROVAL_LEVEL_SETTING, 'read')
      await setSetting('autoRunSandboxCommands', true)
      cleanups.push(async () => {
        await setSetting(AUTO_APPROVAL_LEVEL_SETTING, 'off')
      })
    }
    const threadId = 'contain-first'
    armGuardedYolo(threadId)
    activateGuardedYoloForRun(threadId)
    cleanups.push(() => {
      disableGuardedYolo(threadId)
    })
    await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, opts.containFirst)
    cleanups.push(async () => {
      await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, false)
    })

    let wrapped = 0
    mock.method(SandboxManager, 'isSandboxingEnabled', () => true)
    mock.method(SandboxManager, 'cleanupAfterCommand', () => undefined)
    mock.method(SandboxManager, 'wrapWithSandboxArgv', () => {
      wrapped += 1
      if (opts.wrapFails === true) return Promise.reject(new Error('sandbox wrapper failed'))
      return Promise.resolve({
        argv: ['/bin/sh', '-c', `echo '${CONTAINED_OUTPUT}'; exit ${String(opts.sandboxExit)}`],
        env: { ...process.env },
      })
    })
    mock.method(SandboxManager.getSandboxViolationStore(), 'getViolationsForCommand', () =>
      opts.sandboxExit === 0 ? [] : [{ line: 'deny(1) network-outbound', timestamp: new Date() }],
    )
    setProjectSandboxEnabled(true)
    cleanups.push(() => {
      setProjectSandboxEnabled(false)
      mock.restoreAll()
    })

    const prompts: ApprovalRequest[] = []
    setApprovalHandler((request) => {
      prompts.push(request)
      return Promise.resolve({ approved: false, remember: false })
    })
    cleanups.push(() => {
      setApprovalHandler(null)
    })

    const context: ThreadExecutionContext = {
      projectId: threadId,
      threadId,
      projectRoot: root,
      root,
      checkoutMode: 'shared',
      branch: null,
    }
    const outcome = await Promise.resolve(
      runWithActiveRunIdentity(threadId, () =>
        runWithThreadExecutionContext(context, () =>
          runShellTool.execute(
            {
              command,
              timeout_ms: 30_000,
              ...(opts.expectsBlock === true ? { expects_sandbox_block: true } : {}),
            },
            new AbortController().signal,
          ),
        ),
      ),
    ).then(
      (result) => (typeof result === 'string' ? result : result.result),
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    return { prompts, outcome, wrapped, base }
  }

  // Guarded YOLO answers no read-access question, so without contain-first an
  // outside read widens the seatbelt to its path. With it on, only an explicit
  // grant may; any other read meets the ordinary sandbox boundary.
  it('widens reads only for explicitly granted paths when the setting is on', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'copse-contain-first-read-')))
    const root = join(base, 'project')
    await mkdir(root)
    await writeFile(join(base, 'notes.md'), 'todo\n')
    cleanups.push(async () => rm(base, { recursive: true, force: true }))
    cleanups.push(setWorkspaceRootForTest(root))
    const threadId = 'contain-first-read'
    armGuardedYolo(threadId)
    activateGuardedYoloForRun(threadId)
    cleanups.push(() => {
      disableGuardedYolo(threadId)
    })
    mock.method(SandboxManager, 'isSandboxingEnabled', () => true)
    setProjectSandboxEnabled(true)
    cleanups.push(() => {
      setProjectSandboxEnabled(false)
      mock.restoreAll()
    })
    const roots = { projectRoot: root, executionRoot: root }
    const command = `cat ${join(base, 'notes.md')}`
    const targets = (): string[] | null =>
      runWithActiveRunIdentity(threadId, () => shellReadGrantTargets(command, roots, root))

    await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, false)
    assert.ok(targets(), 'without contain-first the read widens the seatbelt')
    await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, true)
    cleanups.push(async () => {
      await setSetting(GUARDED_YOLO_CONTAIN_FIRST_SETTING, false)
    })
    assert.equal(targets(), null)
  })

  it('runs an external command outside the sandbox when the setting is off', async () => {
    const { outcome, wrapped, prompts, base } = await runGuarded('echo hi > ../outside.txt', {
      containFirst: false,
      sandboxExit: 0,
    })
    assert.equal(wrapped, 0)
    assert.deepEqual(prompts, [])
    assert.match(outcome, /Guarded YOLO · unsandboxed/)
    assert.equal(await readFile(join(base, 'outside.txt'), 'utf8'), 'hi\n')
  })

  it('runs the same command inside the sandbox when the setting is on', async () => {
    const { outcome, wrapped, prompts, base } = await runGuarded('echo hi > ../outside.txt', {
      containFirst: true,
      sandboxExit: 0,
    })
    assert.equal(wrapped, 1)
    assert.deepEqual(prompts, [])
    assert.match(outcome, /Guarded YOLO · project sandbox/)
    assert.ok(outcome.includes(CONTAINED_OUTPUT), outcome)
    await assert.rejects(readFile(join(base, 'outside.txt'), 'utf8'))
  })

  // A network-only external command would not be offered a retry under the
  // static verdict (it would have run outside). Contained first, a block the
  // runner reports is real, and leaving asks even with runner evidence.
  it('asks before retrying outside after a block the sandbox reports', async () => {
    const command = 'curl -fsSL https://example.com/robots.txt'
    const { outcome, wrapped, prompts } = await runGuarded(command, {
      containFirst: true,
      sandboxExit: 1,
    })
    assert.equal(wrapped, 1)
    assert.equal(outcome, 'User declined to run outside the sandbox.')
    assert.deepEqual(
      prompts.map((p) => p.cause),
      ['shell-sandbox-retry'],
    )
  })

  it('keeps the retry unprompted on runner evidence when the setting is off', async () => {
    const { outcome, prompts } = await runGuarded('ls', {
      containFirst: false,
      sandboxExit: 1,
      wrapFails: true,
    })
    assert.deepEqual(prompts, [])
    assert.match(outcome, /Guarded YOLO · unsandboxed retry/)
  })

  it('asks before the same retry when the setting is on', async () => {
    const { outcome, prompts } = await runGuarded('ls', {
      containFirst: true,
      sandboxExit: 1,
      wrapFails: true,
    })
    assert.equal(outcome, 'User declined to run outside the sandbox.')
    assert.deepEqual(
      prompts.map((p) => p.cause),
      ['shell-sandbox-retry'],
    )
  })

  // `git fetch origin` is a shape the `read` auto-approval level allows outside
  // the sandbox. Contain-first still puts the escape in front of a person.
  it('asks before an auto-approvable retry when the setting is on', async () => {
    const { outcome, wrapped, prompts } = await runGuarded('git fetch origin', {
      containFirst: true,
      sandboxExit: 1,
      readAutoApproval: true,
    })
    assert.equal(wrapped, 1)
    assert.equal(outcome, 'User declined to run outside the sandbox.')
    assert.deepEqual(
      prompts.map((p) => p.cause),
      ['shell-sandbox-retry'],
    )
  })

  it("ignores the agent's expects_sandbox_block hint when the setting is on", async () => {
    const { wrapped, prompts, outcome } = await runGuarded('gh repo view', {
      containFirst: true,
      sandboxExit: 0,
      expectsBlock: true,
    })
    assert.equal(wrapped, 1)
    assert.deepEqual(prompts, [])
    assert.ok(outcome.includes(CONTAINED_OUTPUT), outcome)
  })
})
