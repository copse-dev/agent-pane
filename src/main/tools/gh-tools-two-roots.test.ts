import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  getGhPrViewText,
  getGhRunListText,
  getGhRunLogText,
  runGh,
} from '../services/github/gh-service.ts'
import { COMMAND_OUTPUT_MAX_BYTES } from '../services/exec/subprocess-output-cap.ts'
import { getCiFailureLogs, getCiStatus } from '../services/github/github-ci-service.ts'
import {
  runWithThreadExecutionContext,
  type ThreadExecutionContext,
} from '../services/thread-execution-context.ts'
import { setGhAvailableForTest } from '../services/tool-availability.ts'
import { setWorkspaceRootForTest } from '../services/workspace.ts'
import { ghPrViewTool, ghRunListTool, ghRunViewTool } from './gh-tools.ts'
import { getCiFailureLogsTool } from './github-ci-tools.ts'

const gitOk = spawnSync('git', ['--version']).status === 0

/**
 * A stand-in `gh` that answers from the checkout it was started in: `pr view`
 * returns its PR, run view reads its log and other commands echo its PR marker and
 * arguments. It sleeps first so two concurrent calls overlap.
 */
const FAKE_GH = `#!/bin/sh
case "$1" in auth) exit 0 ;; esac
case "$*" in *"--workflow missing.yml"*) printf '[]\\n'; exit 0 ;; esac
sleep 0.05
n=$(cat .pr-number)
if [ "$1 $2" = "run view" ]; then
  cat ".run-$3$4"
  exit $?
fi
if [ "$1 $2" = "pr view" ]; then
  if [ -f .no-pr ]; then
    printf 'no pull requests found for branch "main"\\n' >&2
    exit 1
  fi
  printf '{"number":%s,"title":"PR %s","url":"https://github.com/o/r/pull/%s","state":"OPEN"}\\n' "$n" "$n" "$n"
else
  printf 'pr=%s args=%s\\n' "$n" "$*"
fi
`

/**
 * #3958: the gh helpers take the checkout and project explicitly, and the
 * gh_* tools pass the running turn's. Two turns in two checkouts may call at
 * once; neither may see the other's checkout or the process-global workspace
 * (pointed at a third repository here).
 */
describe(
  'gh tools with two roots at once',
  { skip: !gitOk || process.platform === 'win32' },
  () => {
    const repos = { alpha: '', beta: '', ambient: '' }
    let fakeBin = ''
    let restoreWorkspace: (() => void) | undefined
    const previousEnv = { PATH: process.env['PATH'], preserve: process.env['COPSE_PRESERVE_PATH'] }

    async function makeRepo(branch: string, prNumber: number): Promise<string> {
      const root = await realpath(await mkdtemp(join(tmpdir(), `copse-gh-two-roots-${branch}-`)))
      const git = (...args: string[]): void => {
        const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
        assert.equal(result.status, 0, result.stderr)
      }
      git('init', '-q', '-b', branch)
      git('config', 'user.name', 'Test')
      git('config', 'user.email', 'test@example.com')
      git('config', 'commit.gpgsign', 'false')
      git('commit', '-q', '--allow-empty', '-m', 'init')
      await writeFile(join(root, '.pr-number'), String(prNumber))
      return root
    }

    function turn(projectId: string, root: string): ThreadExecutionContext {
      return {
        projectId,
        threadId: `thread-${projectId}`,
        projectRoot: root,
        root,
        checkoutMode: 'shared',
        branch: null,
      }
    }

    before(async () => {
      repos.alpha = await makeRepo('alpha', 11)
      repos.beta = await makeRepo('beta', 22)
      repos.ambient = await makeRepo('ambient', 99)
      fakeBin = await mkdtemp(join(tmpdir(), 'copse-fake-gh-'))
      await writeFile(join(fakeBin, 'gh'), FAKE_GH, { mode: 0o755 })
      process.env['PATH'] = `${fakeBin}:${previousEnv.PATH ?? ''}`
      process.env['COPSE_PRESERVE_PATH'] = '1'
      restoreWorkspace = setWorkspaceRootForTest(repos.ambient)
      setGhAvailableForTest(true)
    })

    after(async () => {
      restoreWorkspace?.()
      setGhAvailableForTest(null)
      process.env['PATH'] = previousEnv.PATH
      if (previousEnv.preserve === undefined) delete process.env['COPSE_PRESERVE_PATH']
      else process.env['COPSE_PRESERVE_PATH'] = previousEnv.preserve
      for (const dir of [...Object.values(repos), fakeBin]) {
        if (dir) await rm(dir, { recursive: true, force: true })
      }
    })

    it('getGhRunListText runs gh and reads the branch in the checkout it is given', async () => {
      const opts = { limit: 5 }
      const [alpha, beta] = await Promise.all([
        getGhRunListText(opts, { root: repos.alpha, projectId: null }),
        getGhRunListText(opts, { root: repos.beta, projectId: null }),
      ])
      assert.match(alpha, /^pr=11 args=run list .*--branch alpha$/)
      assert.match(beta, /^pr=22 args=run list .*--branch beta$/)
    })

    it('getGhPrViewText reports provenance only for the project it is given', async () => {
      const opts = { includeChecks: false }
      const [alpha, beta] = await Promise.all([
        getGhPrViewText(opts, { root: repos.alpha, projectId: 'alpha' }),
        getGhPrViewText(opts, { root: repos.beta, projectId: null }),
      ])
      assert.match(alpha, /pull\/11/)
      assert.doesNotMatch(alpha, /no project\/repository context/)
      assert.match(beta, /pull\/22/)
      assert.match(beta, /no project\/repository context/)
    })

    it('pins runs to a commit without inferring the unrelated checked-out branch', async () => {
      const selectors = { commit: 'a'.repeat(40), workflow: 'ci.yml', event: 'push' }
      const output = await runWithThreadExecutionContext(turn('alpha', repos.alpha), async () =>
        ghRunListTool.execute(
          ghRunListTool.parameters.parse(selectors),
          new AbortController().signal,
        ),
      )
      assert.ok(typeof output === 'string')
      assert.match(output, /^pr=11 args=run list /)
      assert.match(
        output,
        new RegExp(`--commit ${selectors.commit} --workflow ci.yml --event push$`),
      )
      assert.doesNotMatch(output, /--branch/)
      const explicit = await getGhRunListText(
        { ...selectors, branch: 'beta', limit: 5 },
        { root: repos.alpha, projectId: null },
      )
      assert.match(explicit, /--branch beta --commit/)
      const missing = await getGhRunListText(
        { workflow: 'missing.yml', limit: 5 },
        { root: repos.alpha, projectId: null },
      )
      assert.match(missing, /no matching workflow runs; CI status is unknown/)
    })

    it('directs a branch without an open PR to workflow reads, preserving the CLI error', async () => {
      const marker = join(repos.alpha, '.no-pr')
      await writeFile(marker, '')
      try {
        await assert.rejects(getCiStatus(undefined, repos.alpha), (error: unknown) => {
          assert.ok(error instanceof Error)
          assert.match(error.message, /no pull requests found/)
          assert.match(error.message, /gh_run_list/)
          assert.match(error.message, /unknown/)
          return true
        })
      } finally {
        await rm(marker)
      }
    })

    for (const reader of ['failed steps', 'all steps', 'CI failures'] as const) {
      it('retains the diagnostic and actual end of the run for ' + reader, async () => {
        const padding = 'compiling résumé 🧪\n'.repeat(6000)
        const log = padding + 'Error: missing file in checkout alpha\n' + padding + 'Done in alpha'
        const mode = reader === 'all steps' ? '--log' : '--log-failed'
        await writeFile(join(repos.alpha, '.run-50' + mode), log)
        const signal = new AbortController().signal
        const text = await runWithThreadExecutionContext(turn('alpha', repos.alpha), async () =>
          reader === 'CI failures'
            ? getCiFailureLogsTool.execute({ run_id: 50 }, signal)
            : ghRunViewTool.execute({ run_id: 50, failed_only: reader === 'failed steps' }, signal),
        )
        assert.ok(typeof text === 'string')
        const result = text
        assert.ok(result.endsWith('Done in alpha'), 'lost the end of the run')
        assert.ok(!result.includes('\uFFFD'))
        assert.ok(Buffer.byteLength(result) <= COMMAND_OUTPUT_MAX_BYTES)
        if (reader !== 'CI failures') assert.ok(result.length <= 20_000)
        assert.equal(result.split('Error: missing file in checkout alpha').length - 1, 1)
        assert.equal(result.split('[dropped ').length - 1, 1, 'only one dropped-span summary')
      })
    }

    it('preserves the prefix and tail contracts for tiny previews', async () => {
      await writeFile(join(repos.beta, '.run-19--log-failed'), 'prefix log line and TAIL_ERROR')
      const prefix = await getCiFailureLogs({ runId: 19, cwd: repos.beta, maxBytes: 6 })
      const tail = await getGhRunLogText(
        { runId: 19, maxChars: 10 },
        { root: repos.beta, projectId: null },
      )
      assert.equal(prefix, 'prefix')
      assert.ok(tail.endsWith('TAIL_ERROR'))
    })

    it('keeps Unicode text that fits the character limit', async () => {
      const short = 'first\n' + '🧪'.repeat(8000) + '\nlast'
      await writeFile(join(repos.beta, '.run-18--log-failed'), short)
      const signal = new AbortController().signal
      const text = await runWithThreadExecutionContext(turn('beta', repos.beta), async () =>
        ghRunViewTool.execute({ run_id: 18, failed_only: true }, signal),
      )
      assert.equal(text, short)
    })

    it('keeps earlier parser output for ordinary gh commands', async () => {
      const padding = 'ok\n'.repeat(50_000)
      await writeFile(join(repos.beta, '.run-18--json'), padding + 'Error: hidden\n' + padding)
      const result = await runGh(['run', 'view', '18', '--json'], { cwd: repos.beta })
      assert.equal(result.code, 0)
      assert.ok(result.stdout.includes('[output truncated]'))
      assert.ok(!result.stdout.includes('Error: hidden'))
    })

    it('the gh_* tools use each running turn’s checkout, not the window workspace', async () => {
      const signal = new AbortController().signal
      const runList = (projectId: string, root: string): Promise<unknown> =>
        runWithThreadExecutionContext(turn(projectId, root), async () =>
          ghRunListTool.execute({ limit: 5, failed_only: false }, signal),
        )
      const view = (projectId: string, root: string): Promise<unknown> =>
        runWithThreadExecutionContext(turn(projectId, root), async () =>
          ghPrViewTool.execute({ include_checks: false }, signal),
        )
      const [alphaRuns, betaRuns, alphaView, betaView] = await Promise.all([
        runList('alpha', repos.alpha),
        runList('beta', repos.beta),
        view('alpha', repos.alpha),
        view('beta', repos.beta),
      ])
      assert.match(String(alphaRuns), /^pr=11 args=run list .*--branch alpha$/)
      assert.match(String(betaRuns), /^pr=22 args=run list .*--branch beta$/)
      assert.match(String(alphaView), /pull\/11/)
      assert.match(String(betaView), /pull\/22/)
      for (const text of [alphaView, betaView]) {
        assert.doesNotMatch(String(text), /no project\/repository context/)
      }
    })
  },
)
