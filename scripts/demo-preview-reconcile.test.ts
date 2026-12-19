import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openPullNumbersFromPages,
  planDemoPreviewReconciliation,
  previewBytesByTargetFromTree,
  shouldDeployAfterEmptyPlan,
} from './demo-preview-reconcile.mts'

describe('demo preview reconciliation', () => {
  const workflow = readFileSync('.github/workflows/demo-preview-reconcile.yml', 'utf8')

  it('removes only exact closed-PR preview directory pairs', () => {
    const plan = planDemoPreviewReconciliation(
      [
        'main',
        'release',
        'vendor',
        'pr-12',
        'pr-12-preview',
        'pr-13',
        'pr-13-preview',
        'pr-013',
        'pr-0',
        'pr-14-other',
      ],
      new Set([12]),
      new Map([
        ['pr-12', 10],
        ['pr-12-preview', 5],
        ['pr-13', 8],
        ['pr-13-preview', 4],
      ]),
    )

    assert.deepEqual(plan, {
      openPullCount: 1,
      retainedTargets: ['pr-12', 'pr-12-preview'],
      closedTargets: ['pr-13', 'pr-13-preview'],
      previewBytesBefore: 27,
      previewBytesAfter: 15,
      reclaimedPreviewBytes: 12,
    })
  })

  it('accepts every page of the exhaustive open-pull inventory', () => {
    assert.deepEqual(
      openPullNumbersFromPages([[{ number: 12 }], [{ number: 19 }]]),
      new Set([12, 19]),
    )
    assert.deepEqual(openPullNumbersFromPages([[]]), new Set())
  })

  it('derives byte estimates from Git tree metadata', () => {
    assert.deepEqual(
      previewBytesByTargetFromTree(
        '100644 blob abc 12\tpr-12/app.js\u0000100644 blob def 8\tpr-12-preview/index.html\u0000100644 blob ghi 99\tmain/app.js\u0000',
      ),
      new Map([
        ['pr-12', 12],
        ['pr-12-preview', 8],
      ]),
    )
  })

  it('fails closed on incomplete or malformed inventory data', () => {
    assert.throws(() => openPullNumbersFromPages([]), /paginated array/)
    assert.throws(() => openPullNumbersFromPages([{ number: 12 }]), /paginated array/)
    assert.throws(() => openPullNumbersFromPages([[{ number: 0 }]]), /invalid pull number/)
  })

  it('rebuilds from a racing publisher tip before a normal push', () => {
    const root = mkdtempSync(join(tmpdir(), 'copse-demo-preview-race-'))
    const remote = join(root, 'remote.git')
    const seed = join(root, 'seed')
    const reconcile = join(root, 'reconcile')
    const publisher = join(root, 'publisher')
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Preview test',
          '-c',
          'user.email=preview-test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          ...args,
        ],
        { cwd, encoding: 'utf8' },
      )
    try {
      execFileSync('git', ['init', '--bare', remote])
      execFileSync('git', ['init', seed])
      git(seed, 'config', 'user.name', 'test')
      git(seed, 'config', 'user.email', 'test@example.com')
      for (const target of ['pr-12', 'pr-12-preview', 'pr-13', 'pr-13-preview']) {
        execFileSync('mkdir', ['-p', join(seed, target)])
        writeFileSync(join(seed, target, 'index.html'), target)
      }
      writeFileSync(join(seed, 'pr-13', 'unusual\tname\nπ.txt'), 'weird')
      git(seed, 'add', '.')
      git(seed, 'commit', '-m', 'seed previews')
      git(seed, 'push', remote, 'HEAD:demo-previews')
      execFileSync('git', ['clone', '--branch', 'demo-previews', remote, reconcile])
      execFileSync('git', ['clone', '--branch', 'demo-previews', remote, publisher])
      const treeWithUnusualName = git(reconcile, 'ls-tree', '-rlz', 'HEAD')
      assert.equal(previewBytesByTargetFromTree(treeWithUnusualName).get('pr-13'), 10)

      const stale = planDemoPreviewReconciliation(
        ['pr-12', 'pr-12-preview', 'pr-13', 'pr-13-preview'],
        new Set([12]),
      )
      for (const target of stale.closedTargets) git(reconcile, 'rm', '-r', '--', target)
      git(reconcile, 'commit', '-m', 'remove closed preview')

      execFileSync('mkdir', ['-p', join(publisher, 'pr-99')])
      writeFileSync(join(publisher, 'pr-99', 'index.html'), 'new open preview')
      git(publisher, 'add', '.')
      git(publisher, 'commit', '-m', 'publish pr 99')
      git(publisher, 'push', 'origin', 'HEAD:demo-previews')
      assert.throws(() => git(reconcile, 'push', 'origin', 'HEAD:demo-previews'))

      git(reconcile, 'fetch', '--depth=1', 'origin', 'demo-previews')
      git(reconcile, 'reset', '--hard', 'FETCH_HEAD')
      const refreshed = planDemoPreviewReconciliation(
        ['pr-12', 'pr-12-preview', 'pr-13', 'pr-13-preview', 'pr-99'],
        new Set([12, 99]),
      )
      for (const target of refreshed.closedTargets) git(reconcile, 'rm', '-r', '--', target)
      git(reconcile, 'commit', '-m', 'remove closed preview from fresh tip')
      git(reconcile, 'push', 'origin', 'HEAD:demo-previews')

      const paths = execFileSync(
        'git',
        ['--git-dir', remote, 'ls-tree', '-d', '--name-only', 'demo-previews'],
        {
          encoding: 'utf8',
        },
      ).split('\n')
      assert.ok(paths.includes('pr-12'))
      assert.ok(paths.includes('pr-99'))
      assert.ok(!paths.includes('pr-13'))

      // A remote can accept a push while its client loses the response. The
      // retry then sees no stale targets but must still deploy the accepted tip.
      const acceptedRemotely = planDemoPreviewReconciliation(paths, new Set([12, 99]))
      assert.equal(shouldDeployAfterEmptyPlan(acceptedRemotely, true), true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps manual reconciliation dry by default and deploys only an applied change', () => {
    assert.match(workflow, /workflow_dispatch:/)
    assert.match(workflow, /dry_run:[\s\S]*default: true[\s\S]*type: boolean/)
    assert.match(workflow, /gh api --paginate --slurp/)
    assert.match(workflow, /pull-requests: read/)
    assert.match(workflow, /git ls-tree -d --name-only HEAD/)
    assert.match(workflow, /git ls-tree -rlz HEAD/)
    assert.match(workflow, /git push origin HEAD:demo-previews/)
    assert.match(workflow, /if: needs\.reconcile\.outputs\.changed == 'true'/)
  })
})
describe('demo preview push eligibility', () => {
  const workflow = readFileSync('.github/workflows/demo-preview.yml', 'utf8')
  const publishScript = workflow.match(
    /^ {6}- id: commit\n[\s\S]*?^ {8}run: \|\n((?:(?:^ {10}[^\n]*|^)\n)+)/m,
  )?.[1]
  const head = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const claim = {
    state: 'open',
    head: { repo: { full_name: 'copse-dev/agent-pane' }, ref: 'copse/preview', sha: head },
    labels: [{ name: 'demo-preview' }],
  }
  const cases = [
    ['healthy', claim],
    ['closed', { ...claim, state: 'closed' }],
    ['unlabeled', { ...claim, labels: [] }],
    ['superseded', { ...claim, head: { ...claim.head, sha: 'b'.repeat(40) } }],
    ['unavailable', null],
  ] as const

  for (const [change, current] of cases) {
    const outcome =
      change === 'healthy'
        ? 'pushes after a valid restack'
        : `stops a ${change} preview after restack`
    it(outcome, () => {
      assert.ok(publishScript, 'expected the inline publish shell')
      const root = mkdtempSync(join(tmpdir(), 'copse-demo-preview-push-'))
      const remote = join(root, 'remote.git')
      const seed = join(root, 'seed')
      const bin = join(root, 'bin')
      const output = join(root, 'output')
      const calls = join(root, 'calls')
      const git = (cwd: string, ...args: string[]): string =>
        execFileSync(
          'git',
          [
            '-c',
            'user.name=Preview test',
            '-c',
            'user.email=preview-test@example.invalid',
            '-c',
            'commit.gpgsign=false',
            ...args,
          ],
          { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        )
      try {
        mkdirSync(bin)
        git(root, 'init', '--bare', remote)
        git(root, 'init', seed)
        for (const dir of ['pr-42', 'pr-42-preview', 'vendor/monaco/1']) {
          mkdirSync(join(seed, dir), { recursive: true })
          writeFileSync(join(seed, dir, 'index.html'), 'existing preview')
        }
        git(seed, 'add', '.')
        git(seed, 'commit', '-m', 'seed existing preview')
        git(seed, 'push', remote, 'HEAD:demo-previews')
        if (change === 'closed') git(seed, 'rm', '-r', '--', 'pr-42', 'pr-42-preview')
        writeFileSync(join(seed, 'race.txt'), 'another publisher')
        git(seed, 'add', '.')
        git(seed, 'commit', '-m', 'racing publisher')
        const rival = git(seed, 'rev-parse', 'HEAD').trim()

        mkdirSync(join(root, 'dist/demo'), { recursive: true })
        mkdirSync(join(root, 'site'))
        mkdirSync(join(root, 'scripts'))
        writeFileSync(join(root, 'dist/demo/index.html'), '<head></head><body>new demo</body>')
        writeFileSync(join(root, 'dist/demo/monaco-bundle.css'), '/* Monaco CSS */')
        writeFileSync(join(root, 'dist/demo/monaco-bundle.js'), '/* Monaco JS */')
        writeFileSync(join(root, 'dist/demo/mermaid-frame.html'), '<head></head>')
        writeFileSync(join(root, 'dist/demo/mermaid-frame.js'), '/* Mermaid JS */')
        const sharedAssetScript = 'scripts/share-demo-assets.mts'
        copyFileSync(sharedAssetScript, join(root, sharedAssetScript))
        execFileSync(
          process.execPath,
          [sharedAssetScript, 'prepare', 'dist/demo', 'dist/demo-shared-assets'],
          {
            cwd: root,
          },
        )
        writeFileSync(join(root, 'site/index.html'), '<a href="demo/main/">demo</a>')
        writeFileSync(join(root, 'scripts/mark-noindex.mts'), '')
        writeFileSync(output, '')
        writeFileSync(calls, '')
        writeFileSync(join(root, 'first.json'), JSON.stringify(claim))
        if (current) writeFileSync(join(root, 'next.json'), JSON.stringify(current))

        // The first actual push loses to a real concurrent bare-origin
        // update. It is important this isn't just a mocked push exit code.
        writeFileSync(
          join(bin, 'git'),
          `#!/bin/bash
set -eu
if [[ "$*" == "-C previews-branch push origin demo-previews" ]]; then
  if [ ! -f "$FIXTURE_ROOT/raced" ]; then
    "$REAL_GIT" -C "$FIXTURE_ROOT/seed" push "$FIXTURE_REMOTE" HEAD:demo-previews >&2
    touch "$FIXTURE_ROOT/raced"
  fi
  echo push >> "$FIXTURE_ROOT/calls"
fi
exec "$REAL_GIT" "$@"
`,
          { mode: 0o755 },
        )
        writeFileSync(
          join(bin, 'gh'),
          `#!/bin/bash
set -eu
[ "$*" = 'api repos/copse-dev/agent-pane/pulls/42' ]
echo read >> "$FIXTURE_ROOT/calls"
if [ -f "$FIXTURE_ROOT/raced" ]; then
  [ -f "$FIXTURE_ROOT/next.json" ] || exit 7
  cat "$FIXTURE_ROOT/next.json"
else
  cat "$FIXTURE_ROOT/first.json"
fi
`,
          { mode: 0o755 },
        )
        if (process.platform === 'darwin') {
          writeFileSync(
            join(bin, 'sed'),
            `#!/bin/bash
if [ "$1" = -i ]; then
  shift
  exec /usr/bin/sed -i '' "$@"
fi
exec /usr/bin/sed "$@"
`,
            { mode: 0o755 },
          )
        }

        const result = spawnSync('bash', ['-c', `sleep() { :; }\n${publishScript}`], {
          cwd: root,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env['PATH'] ?? ''}`,
            GITHUB_OUTPUT: output,
            TARGET: 'pr-42',
            LABEL: 'PR #42',
            REPO: 'copse-dev/agent-pane',
            SHA: head,
            HEAD_REF: 'copse/preview',
            MONACO_VERSION: '1',
            DEMO_PREVIEW_LABEL: 'demo-preview',
            GH_TOKEN: 'fixture',
            REAL_GIT: execFileSync('which', ['git'], { encoding: 'utf8' }).trim(),
            FIXTURE_ROOT: root,
            FIXTURE_REMOTE: remote,
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_0: `url.file://${remote}.insteadOf`,
            GIT_CONFIG_VALUE_0:
              'https://x-access-token:fixture@github.com/copse-dev/agent-pane.git',
            GIT_CONFIG_KEY_1: 'commit.gpgsign',
            GIT_CONFIG_VALUE_1: 'false',
          },
        })
        assert.equal(result.status, change === 'unavailable' ? 7 : 0, result.stderr)
        const history = readFileSync(calls, 'utf8').trim().split('\n')
        const tip = git(root, '--git-dir', remote, 'rev-parse', 'demo-previews').trim()
        if (change === 'healthy') {
          assert.deepEqual(history, ['read', 'push', 'read', 'push'])
          assert.equal(git(root, '--git-dir', remote, 'rev-parse', `${tip}^`).trim(), rival)
          const html = git(root, '--git-dir', remote, 'show', `${tip}:pr-42/index.html`)
          assert.equal(html, readFileSync(join(root, 'dist/demo/index.html'), 'utf8'))
          const sharedAssets: ReadonlyArray<
            readonly [kind: string, name: string, contents: string]
          > = [
            ['monaco', 'monaco-bundle.js', '/* Monaco JS */'],
            ['mermaid', 'mermaid-frame.js', '/* Mermaid JS */'],
          ]
          for (const [kind, name, contents] of sharedAssets) {
            const assetDir = html.match(
              new RegExp(String.raw`content="\.\./(vendor/demo-assets/${kind}/[a-f0-9]{64}/)"`),
            )?.[1]
            assert.ok(assetDir)
            assert.equal(
              git(root, '--git-dir', remote, 'show', `${tip}:${assetDir}${name}`),
              contents,
            )
          }
          assert.equal(readFileSync(output, 'utf8').trim(), 'published=true')
        } else {
          assert.deepEqual(history, ['read', 'push', 'read'])
          assert.equal(tip, rival)
          assert.equal(git(root, '--git-dir', remote, 'ls-tree', tip, 'vendor/demo-assets'), '')
          assert.equal(
            readFileSync(output, 'utf8').trim(),
            change === 'unavailable' ? '' : 'published=false',
          )
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  }
})
