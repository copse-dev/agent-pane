import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./share-demo-assets.mts', import.meta.url))

function run(command: string, source: string, target: string): void {
  const child = spawnSync(process.execPath, [script, command, source, target], { encoding: 'utf8' })
  if (child.status !== 0) throw new Error(child.stderr)
}

function fixture(path: string, version: string, css?: string): void {
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'index.html'), '<!doctype html><head></head>')
  writeFileSync(join(path, 'app.js'), 'unique application code')
  writeFileSync(join(path, 'monaco-bundle.css'), css ?? '@font-face{src:url("./codicon-V1.ttf")}')
  writeFileSync(join(path, 'codicon-V1.ttf'), 'font bytes')
  writeFileSync(join(path, 'monaco-bundle.js'), `/* monaco ${version} */`)
  writeFileSync(join(path, 'mermaid-frame.html'), `<!-- Mermaid ${version} -->`)
  writeFileSync(join(path, 'mermaid-frame.js'), `/* mermaid ${version} */`)
}

test('shares identical previews, preserves versions and restacks without changing other paths', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'share-demo-assets-'))
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
  })
  const vendor = join(root, 'vendor', 'demo-assets')
  const legacy = join(root, 'release')
  fixture(legacy, 'legacy')
  const previews: ReadonlyArray<readonly [name: string, version: string]> = [
    ['pr-1', 'a'],
    ['pr-2', 'a'],
    ['pr-3', 'b'],
    ['pr-4', 'c'],
  ]
  for (const [name, version] of previews) {
    const demo = join(root, name)
    const staging = join(root, `saved-${name}`)
    fixture(demo, version)
    run('prepare', demo, staging)
    run('install', staging, vendor)
    run('install', staging, vendor) // retries are idempotent
    const index = readFileSync(join(demo, 'index.html'), 'utf8')
    for (const kind of ['monaco', 'mermaid'] as const) {
      const hash = readdirSync(join(staging, kind))[0]
      assert(hash !== undefined)
      assert(index.includes(`../vendor/demo-assets/${kind}/${hash}/`))
    }
    assert.deepEqual(readdirSync(demo), ['app.js', 'codicon-V1.ttf', 'index.html'])
  }
  assert.equal(readdirSync(join(vendor, 'monaco')).length, 3)
  assert.equal(readdirSync(join(vendor, 'mermaid')).length, 3)
  assert.equal(readFileSync(join(legacy, 'monaco-bundle.js'), 'utf8'), '/* monaco legacy */')
  assert.equal(readFileSync(join(legacy, 'index.html'), 'utf8'), '<!doctype html><head></head>')
  const stage = join(root, 'saved-pr-1')
  const key = readdirSync(join(stage, 'monaco'))[0] ?? ''
  writeFileSync(join(vendor, 'monaco', key, 'codicon-V1.ttf'), 'wrong existing bytes')
  assert.throws(() => {
    run('install', stage, vendor)
  }, /Shared asset mismatch/)
  assert.equal(
    readFileSync(join(vendor, 'monaco', key, 'codicon-V1.ttf'), 'utf8'),
    'wrong existing bytes',
  )
  writeFileSync(join(stage, 'monaco', key, 'monaco-bundle.js'), 'wrong staged bytes')
  assert.throws(() => {
    run('install', stage, vendor)
  }, /Staged asset mismatch/)
})

test('refuses unaccounted relative Monaco CSS references without editing the preview', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'share-demo-assets-'))
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
  })
  const demo = join(root, 'pr')
  fixture(demo, 'a', 'div{background:url("./other.svg")}')
  assert.throws(() => {
    run('prepare', demo, join(root, 'staged'))
  }, /Unexpected Monaco CSS URL/)
  assert.equal(readFileSync(join(demo, 'index.html'), 'utf8'), '<!doctype html><head></head>')
  assert.equal(readFileSync(join(demo, 'monaco-bundle.js'), 'utf8'), '/* monaco a */')
})
