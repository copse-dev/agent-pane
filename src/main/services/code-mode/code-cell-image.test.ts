import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CODE_CELL_IMAGE_TAG,
  codeCellImageFingerprint,
  codeCellImageTag,
  ensureCodeCellImage,
} from './code-cell-image.ts'

/**
 * A fake Docker client on PATH: `image inspect` prints `label` (or fails when
 * it is null), `image ls` prints `listed`, `image rm` of `inUse` fails as
 * Docker does for an image a container holds, and every call is logged.
 */
async function withFakeDocker<T>(
  options: { label: string | null; listed: string[]; inUse?: string },
  run: (runner: string) => Promise<T>,
): Promise<{ result: T; calls: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'copse-code-cell-image-'))
  const log = join(dir, 'calls.log')
  const runner = join(dir, 'runner.cjs')
  writeFileSync(runner, '// the bundled runner\n')
  writeFileSync(
    join(dir, 'docker'),
    [
      '#!/bin/sh',
      `echo "$*" >> '${log}'`,
      'case "$1 $2" in',
      options.label === null
        ? '  "image inspect") echo "No such image" >&2; exit 1 ;;'
        : `  "image inspect") echo '${options.label}'; exit 0 ;;`,
      `  "image ls") printf '%s\\n' ${options.listed.map((tag) => `'${tag}'`).join(' ')}; exit 0 ;;`,
      `  "image rm") [ "$3" = '${options.inUse ?? ''}' ] && { echo "conflict: image is being used by running container" >&2; exit 1; }; exit 0 ;;`,
      'esac',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const previousPath = process.env['PATH']
  process.env['PATH'] = `${dir}:${previousPath ?? ''}`
  try {
    const result = await run(runner)
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    return { result, calls }
  } finally {
    if (previousPath === undefined) delete process.env['PATH']
    else process.env['PATH'] = previousPath
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('the code-cell image', { skip: process.platform === 'win32' }, () => {
  it('is tagged by its fingerprint, so two builds of the runner never share a tag', async () => {
    const tag = codeCellImageTag('0123456789abcdef'.repeat(4))
    assert.equal(tag, 'copse-code-cell:0123456789abcdef')
    assert.match(tag, CODE_CELL_IMAGE_TAG)
    assert.doesNotMatch('copse-code-cell:local', CODE_CELL_IMAGE_TAG)
  })

  it('is reused when the tag carries this runner’s fingerprint, without building', async () => {
    // Every fake gets the same runner, so the fingerprint carries over.
    const { result: wanted } = await withFakeDocker({ label: null, listed: [] }, (runner) =>
      codeCellImageFingerprint({ runner }),
    )
    const { result, calls } = await withFakeDocker({ label: wanted, listed: [] }, (runner) =>
      ensureCodeCellImage('docker', { runner }),
    )
    assert.equal(result, codeCellImageTag(wanted))
    assert.deepEqual(calls, [
      `image inspect --format {{index .Config.Labels "dev.copse.worker-fingerprint"}} ${result}`,
    ])
  })

  it("builds a missing one and untags other versions' images that no container holds", async () => {
    const { result: wanted } = await withFakeDocker({ label: null, listed: [] }, (runner) =>
      codeCellImageFingerprint({ runner }),
    )
    const { result, calls } = await withFakeDocker(
      {
        label: null,
        // `image ls` lists the image just built too, which no container holds yet.
        listed: [
          'copse-code-cell:1111111111111111',
          codeCellImageTag(wanted),
          'copse-code-cell:2222222222222222',
          'copse-code-cell:local',
          'copse-code-cell:<none>',
        ],
        inUse: 'copse-code-cell:2222222222222222',
      },
      (runner) => ensureCodeCellImage('docker', { runner }),
    )
    assert.equal(result, codeCellImageTag(wanted))
    const build = calls.find((call) => call.startsWith('build '))
    assert.ok(build?.includes(`--tag ${result}`), String(build))
    // Every other fingerprint tag is asked for, the one a container holds stays,
    // and the new image and names this app never makes are left alone.
    assert.deepEqual(
      calls.filter((call) => call.startsWith('image rm')),
      ['image rm copse-code-cell:1111111111111111', 'image rm copse-code-cell:2222222222222222'],
    )
  })

  it('is rebuilt when its tag carries another runner’s fingerprint', async () => {
    const { result, calls } = await withFakeDocker({ label: 'other', listed: [] }, (runner) =>
      ensureCodeCellImage('docker', { runner }),
    )
    const build = calls.find((call) => call.startsWith('build '))
    assert.ok(build?.includes(`--tag ${result}`), String(build))
  })
})
