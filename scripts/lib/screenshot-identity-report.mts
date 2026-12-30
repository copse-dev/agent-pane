/** Read-only measurement. Never bless a hash, a review decision or a skipped render. */
import { parseIdentityRecords, sha256Hex, type MarkerState } from './screenshot-identity.mts'

type Runner = 'github-hosted' | 'self-hosted'
interface Render {
  run: string
  attempt: string
  shard: string
  runner: Runner
  sha256: string
}
interface Group {
  identity: string
  name: string
  spec: string
  renders: Render[]
}
interface Rate {
  singletons: number
  scored: number
  exact: number
  /** Fraction of scored groups. No repeat observations means no rate. */
  rate: number | null
}
interface Agreement {
  overall: Rate
  within: Record<Runner, Rate>
  mixed: Rate
}
type MarkerCounts = Record<MarkerState, number>
interface Report extends Agreement {
  repository: string
  duplicateShards: number
  shards: MarkerCounts
  records: MarkerCounts
  unreliableRecordShare: number | null
  results: { rendered: number; restored: number; unknown: number; absent: number }
  byName: ({ name: string } & Agreement)[]
  disagreements: Group[]
}

function rate(): Rate {
  return { singletons: 0, scored: 0, exact: 0, rate: null }
}
function agreement(): Agreement {
  return {
    overall: rate(),
    within: { 'github-hosted': rate(), 'self-hosted': rate() },
    mixed: rate(),
  }
}

function score(target: Rate, renders: Render[]): boolean {
  if (renders.length < 2) {
    target.singletons += renders.length
    return false
  }
  const exact = new Set(renders.map((r) => r.sha256)).size === 1
  target.scored++
  if (exact) target.exact++
  target.rate = target.exact / target.scored
  return !exact
}

// A mixed group can be perfectly consistent within each runner class yet
// disagree across them. Image is itself hashed into the version 1 identity.
function record(target: Agreement, renders: Render[]): boolean {
  const hosted = renders.filter((r) => r.runner === 'github-hosted')
  const selfHosted = renders.filter((r) => r.runner === 'self-hosted')
  score(target.within['github-hosted'], hosted)
  score(target.within['self-hosted'], selfHosted)
  if (hosted.length && selfHosted.length) score(target.mixed, renders)
  return score(target.overall, renders)
}

function order(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareRenders(a: Render, b: Render): number {
  return order(a.run, b.run) || order(a.attempt, b.attempt) || order(a.shard, b.shard)
}

function markers(): MarkerCounts {
  return { valid: 0, missing: 0, invalidated: 0 }
}

/**
 * Consume one shard at a time. Keep only observations, never the large
 * dependency maps. Run attempts are separate renders, duplicate downloads
 * of the same shard are not. Reject ambiguity instead of choosing a winner.
 */
export function measureScreenshotIdentities(inputs: Iterable<string>): Report {
  const groups = new Map<string, Group>()
  const names = new Map<string, Agreement>()
  const shards = markers()
  const records = markers()
  const results = { rendered: 0, restored: 0, unknown: 0, absent: 0 }
  const downloads = new Map<string, string>()
  const captures = new Set<string>()
  let repository: string | undefined
  let duplicateShards = 0
  for (const text of inputs) {
    const input = parseIdentityRecords(text)
    const { provenance, marker } = input
    repository ??= provenance.repository
    if (repository !== provenance.repository) throw new Error('Expected one repository')
    const { run, attempt, job, shard } = provenance
    const runner = provenance.runner.environment
    if (runner !== 'github-hosted' && runner !== 'self-hosted')
      throw new Error('Unknown runner class')
    const key = JSON.stringify([run, attempt, job, shard.split('/')[0]])
    const digest = sha256Hex(text)
    const prior = downloads.get(key)
    if (prior !== undefined) {
      if (prior !== digest) throw new Error('Conflicting shard ' + key)
      duplicateShards++
      continue
    }
    downloads.set(key, digest)
    shards[marker]++
    records[marker] += input.records.length
    for (const { name, spec, identity, result } of input.records) {
      const capture = JSON.stringify([run, attempt, name])
      if (captures.has(capture)) throw new Error('Duplicate screenshot in run attempt: ' + name)
      captures.add(capture)
      if (!names.has(name)) names.set(name, agreement())
      if (!result) results.absent++
      else if (marker !== 'valid' || result.rendered === null) results.unknown++
      else if (!result.rendered) results.restored++
      else {
        results.rendered++
        const group: Group = groups.get(identity) ?? { name, spec, identity, renders: [] }
        group.renders.push({ run, attempt, shard, runner, sha256: result.sha256 })
        groups.set(identity, group)
      }
    }
  }
  if (!repository) throw new Error('No screenshot identity records supplied')
  const sum = agreement()
  const disagreements: Group[] = []
  for (const group of groups.values()) {
    const perName = names.get(group.name)
    if (!perName) throw new Error('Missing screenshot name')
    record(perName, group.renders)
    if (record(sum, group.renders)) {
      group.renders.sort(compareRenders)
      disagreements.push(group)
    }
  }
  const total = records.missing + records.invalidated + records.valid
  return {
    repository,
    duplicateShards,
    shards,
    records,
    results,
    unreliableRecordShare: total ? (records.missing + records.invalidated) / total : null,
    ...sum,
    byName: [...names].sort(([a], [b]) => order(a, b)).map(([name, value]) => ({ name, ...value })),
    disagreements: disagreements.sort((a, b) => order(a.identity, b.identity)),
  }
}
