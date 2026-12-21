import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  identityHash,
  serializeIdentityRecords,
  sha256Hex,
  type IdentityRecords,
  type MarkerState,
} from './screenshot-identity.mts'
import { measureScreenshotIdentities } from './screenshot-identity-report.mts'

interface Options {
  run?: string
  shard?: string
  attempt?: string
  runner?: string
  repo?: string
  image?: string
  marker?: MarkerState
  rendered?: boolean | null
  png?: string | null
  name?: string
}

function sample(options: Options = {}): string {
  const spec = 'tests/e2e/activity.e2e.ts'
  const files = { [spec]: sha256Hex('source') }
  const environment = {
    electron: '44',
    chromium: '152',
    node: '24',
    os: 'Linux',
    arch: 'X64',
    image: options.image ?? 'ubuntu24/A',
    headless: 'unset',
    timezone: 'UTC',
    systemFonts: 'fonts',
  }
  const entry = {
    name: options.name ?? 'activity.png',
    spec,
    inputs: {
      spec: [spec],
      fixtures: [],
      renderer: [],
      assets: [],
      dependencies: [],
      capture: [],
    },
  }
  const value: IdentityRecords = {
    version: 1,
    files,
    environment,
    marker: options.marker ?? 'valid',
    provenance: {
      repository: options.repo ?? 'copse-dev/agent-pane',
      run: options.run ?? '1',
      attempt: options.attempt ?? '1',
      job: 'e2e',
      event: 'pull_request',
      shard: options.shard ?? '1/2',
      checkout: 'a'.repeat(40),
      head: 'b'.repeat(40),
      base: null,
      runner: { name: 'agent', environment: options.runner ?? 'github-hosted' },
    },
    records: [
      {
        ...entry,
        identity: identityHash(entry, files, environment),
        result:
          options.png === null
            ? null
            : {
                sha256: sha256Hex(options.png ?? 'a'),
                bytes: 1,
                rendered: options.rendered === undefined ? true : options.rendered,
              },
      },
    ],
  }
  return serializeIdentityRecords(value)
}

describe('screenshot identity measurements', () => {
  it('counts exact agreement per repeated identity with singletons and names separate', () => {
    const parts = [
      sample(),
      sample({ attempt: '2' }),
      sample({ run: '2', png: 'b', image: 'v2' }),
      sample({ run: '3', png: 'c', image: 'v2' }),
      sample({ run: '4', name: 'other.png' }),
    ]
    const report = measureScreenshotIdentities(parts)
    assert.deepEqual(report, measureScreenshotIdentities([...parts].reverse()))
    assert.deepEqual(report.overall, { singletons: 1, scored: 2, exact: 1, rate: 0.5 })
    assert.equal(report.byName[0]?.name, 'activity.png')
    assert.equal(report.byName[0].overall.scored, 2)
    assert.equal(report.byName[1]?.overall.rate, null)
    assert.equal(report.disagreements.length, 1)
    assert.deepEqual(
      report.disagreements[0]?.renders.map((r) => r.run),
      ['2', '3'],
    )
    assert.equal(report.mixed.rate, null)
  })

  it('scores runner classes independently even when images are shared', () => {
    const report = measureScreenshotIdentities([
      sample(),
      sample({ run: '2' }),
      sample({ run: '3', runner: 'self-hosted', png: 'b' }),
      sample({ run: '4', runner: 'self-hosted', png: 'b' }),
    ])
    assert.equal(report.mixed.scored, 1)
    assert.equal(report.mixed.rate, 0)
    assert.equal(report.within['github-hosted'].rate, 1)
    assert.equal(report.within['self-hosted'].rate, 1)
    assert.deepEqual(report.byName[0]?.within, report.within)
  })

  it('reports marker loss by both shard and record without trusting restored or unknown results', () => {
    const report = measureScreenshotIdentities([
      sample({ marker: 'invalidated', rendered: true }),
      sample({ run: '2', marker: 'missing', rendered: null }),
      sample({ run: '3', rendered: false }),
      sample({ run: '4', png: null }),
      sample({ run: '5', rendered: null }),
      sample({ run: '6' }),
    ])
    assert.deepEqual(report.shards, { valid: 4, missing: 1, invalidated: 1 })
    assert.deepEqual(report.records, { valid: 4, missing: 1, invalidated: 1 })
    assert.equal(report.unreliableRecordShare, 2 / 6)
    assert.deepEqual(report.results, { rendered: 1, restored: 1, unknown: 3, absent: 1 })
    assert.equal(report.overall.rate, null)
    assert.equal(report.overall.singletons, 1)
  })

  it('counts a downloaded shard once and refuses inconsistent copies or cross-shard duplicates', () => {
    const report = measureScreenshotIdentities([sample(), sample()])
    assert.equal(report.duplicateShards, 1)
    assert.equal(report.shards.valid, 1)
    assert.equal(report.overall.rate, null)
    assert.throws(
      () => measureScreenshotIdentities([sample(), sample({ png: 'b' })]),
      /Conflicting shard/,
    )
    assert.throws(
      () => measureScreenshotIdentities([sample(), sample({ shard: '2/2' })]),
      /Duplicate screenshot/,
    )
  })

  it('rejects unverifiable records, mixed repositories and unknown runners', () => {
    assert.throws(() => measureScreenshotIdentities([]), /No screenshot/)
    assert.throws(() => measureScreenshotIdentities(['{}']), /Invalid screenshot/)
    assert.throws(
      () =>
        measureScreenshotIdentities([sample().replace(sha256Hex('source'), sha256Hex('other'))]),
      /identity mismatch/,
    )
    assert.throws(
      () => measureScreenshotIdentities([sample(), sample({ repo: 'another/repo' })]),
      /repository/,
    )
    assert.throws(() => measureScreenshotIdentities([sample({ runner: 'local' })]), /runner/)
  })
})
