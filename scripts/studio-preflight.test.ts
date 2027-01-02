import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { auditSenders, inspectInventory } from './studio-preflight.mts'

type Fixture = {
  cwd: string
  write: (file: string, text?: string) => void
  commit: () => string
  weights: (seconds?: Record<string, number>) => void
  spec: (name: string) => string
  cleanup: () => void
}

function fixture(): Fixture {
  const cwd = mkdtempSync(join(tmpdir(), 'copse-preflight-fixture-'))
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git('init', '-q')
  const write = (file: string, text = '// fixture\n'): void => {
    const path = join(cwd, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  const commit = (): string => {
    git('add', '-A')
    git(
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'user.name=fixture',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      'commit',
      '-qm',
      'fixture',
    )
    return git('rev-parse', 'HEAD')
  }
  const weights = (seconds: Record<string, number> = {}): void => {
    write('scripts/e2e-shard-weights.json', JSON.stringify({ seconds }))
  }
  const spec = (name: string): string => `tests/e2e/${name}.e2e.ts`
  write('wdio.ci.conf.ts', "export default { exclude: ['./tests/e2e/staged.e2e.ts'] }")
  write(spec('legacy'))
  write(spec('staged'))
  weights()
  return {
    cwd,
    write,
    commit,
    weights,
    spec,
    cleanup: (): void => {
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

void test('shows new unweighted spec and newly enabled spec without relabeling legacy gaps', () => {
  const f = fixture()
  try {
    const base = f.commit()
    f.write(f.spec('new'))
    f.write(f.spec('weighted'))
    f.write(f.spec('agent-eval-drive'))
    f.write('wdio.ci.conf.ts', 'export default { exclude: [] }')
    f.weights({ [f.spec('weighted')]: 12 })
    const head = f.commit()
    f.write(f.spec('dirty'))
    assert.deepEqual(inspectInventory(f.cwd, base, head), {
      newMissing: [f.spec('new'), f.spec('staged')],
      missingBefore: 1,
      missingAfter: 3,
    })
    assert.throws(() => inspectInventory(f.cwd, head, base), /not an ancestor/u)
    assert.throws(() => inspectInventory(f.cwd, 'HEAD', head), /full/u)
  } finally {
    f.cleanup()
  }
})

void test('measured entries clear the advisory, and malformed evidence does not pass', () => {
  const f = fixture()
  try {
    const base = f.commit()
    f.write(f.spec('new'))
    f.weights({ [f.spec('new')]: 7.2 })
    const head = f.commit()
    assert.deepEqual(inspectInventory(f.cwd, base, head), {
      newMissing: [],
      missingBefore: 1,
      missingAfter: 1,
    })
    f.write('scripts/e2e-shard-weights.json', '{"seconds":{"invalid":-1}}')
    const bad = f.commit()
    assert.throws(() => inspectInventory(f.cwd, base, bad), /invalid/u)
  } finally {
    f.cleanup()
  }
})

void test('leaves missing objects unavailable in a partial clone without fetching them', () => {
  const f = fixture()
  try {
    const head = f.commit()
    const sourceGit = (...args: string[]): Buffer => execFileSync('git', ['-C', f.cwd, ...args])
    sourceGit('config', 'uploadpack.allowFilter', 'true')
    sourceGit('config', 'uploadpack.allowAnySHA1InWant', 'true')
    const partial = join(f.cwd, 'blobless')
    execFileSync('git', [
      'clone',
      '--quiet',
      '--no-checkout',
      '--filter=blob:none',
      pathToFileURL(f.cwd).href,
      partial,
    ])
    const missingObjects = (): string[] =>
      execFileSync('git', ['-C', partial, 'rev-list', '--objects', '--missing=print', head], {
        encoding: 'utf8',
        env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
      })
        .split('\n')
        .filter((line) => line.startsWith('?'))
        .sort()
    const missingBefore = missingObjects()
    assert.ok(missingBefore.length > 0, 'the fixture must actually be missing blobs')

    assert.throws(() => inspectInventory(partial, head, head), /e2e-shard-weights\.json/u)
    assert.deepEqual(missingObjects(), missingBefore)
  } finally {
    f.cleanup()
  }
})

function seedSenderFixture(f: Fixture): void {
  // The installed audit also checks the isolated overlay's owner binding directly.
  f.write(
    'src/main/windows/protected-confirmation-overlay.ts',
    [
      'function pendingForOverlaySender(event) {',
      '  const confirmation = pending.get(event.sender.id)',
      '  if (!confirmation || event.sender !== confirmation.view.webContents) return',
      '  if (event.senderFrame !== event.sender.mainFrame) return',
      '  return confirmation',
      '}',
      'function registerHandlers() {}',
    ].join('\n'),
  )
  f.write(
    'src/main/services/clients/client-action-ipc.ts',
    'const assertOwner = (event) => { assertMainFrameSender(event, win) }',
  )
  for (const [path, guard, count] of [
    ['src/main/services/diagnostics/perf-ipc.ts', 'isTrustedAppFrame(event.senderFrame)', 1],
    ['src/main/services/plugins/plugin-browser-panel.ts', 'isWindowMainFrameSender(event, win)', 1],
    ['src/main/services/video/video-decoder.ts', 'isWindowMainFrameSender(event, win)', 2],
    ['src/main/ipc/vnc.ts', 'isMainFrameSender(event, win)', 2],
  ] as const) {
    f.write(
      path,
      Array.from(
        { length: count },
        (_, i) => `const audit${String(i)} = (event) => { if (!${guard}) return }`,
      ).join('\n'),
    )
  }
}

void test('existing sender audit reads candidate TypeScript as data and still detects missing gate', () => {
  const f = fixture()
  try {
    seedSenderFixture(f)
    f.write('scripts/ipc-sender-checks.test.ts', 'throw new Error("candidate audit must not run")')
    const probe = 'throw new Error("do not execute source files")\n'
    const path = 'src/main/ipc/fixture.ts'
    f.write(
      path,
      probe + "ipcMain.handle('fixture:entry', (event) => { assertMainFrameSender(event, win) })",
    )
    const passing = auditSenders(f.cwd, f.commit())
    assert.equal(passing.ok, true, passing.output)
    f.write(path, probe + "ipcMain.handle('fixture:entry', () => { return 'fixture' })")
    const failing = auditSenders(f.cwd, f.commit())
    assert.equal(failing.ok, false, failing.output)
    assert.match(failing.output, /fixture:entry/u)
  } finally {
    f.cleanup()
  }
})
