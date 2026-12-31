/**
 * Test oracle — recommends which tests to run for a set of changes, so you can
 * run the expensive e2e tier (sharded 8× in CI) less often.
 *
 * It is a local accelerator and a CI cost selector: it identifies the tests
 * most likely affected by a diff. CI trusts a subset only at HIGH confidence;
 * broad or LOW-confidence changes run the full tier.
 *
 * How it maps changes → tests:
 *   • e2e specs barely import source — they drive the built app through DOM
 *     selectors and aria-labels (`#pane-files`, `.titlebar-btn`, "Terminal").
 *     Those same strings live in the renderer/HTML/CSS that defines them, so we
 *     build each spec's *selector vocabulary* and select a spec when a changed
 *     file contains one of its selectors. We also follow real imports (helpers
 *     and the few specs that import a src module directly).
 *   • unit tests (`*.test.ts`) import source directly, so those are selected via
 *     a transitive import graph — exact, no heuristics.
 *
 * Confidence:
 *   • HIGH  — every changed source file was mapped to at least one test (or is a
 *             non-code file). The selected subset is trustworthy.
 *   • LOW   — some changed source has no selector match and no importing test
 *             (typically backend/logic with no DOM coupling). The subset may be
 *             incomplete; a full run is the safe choice. Reported explicitly.
 *   • Broad — a cross-cutting file changed (wdio config, e2e helpers, index.html,
 *             store, preload api, build scripts, lockfile…). Everything is
 *             recommended.
 *
 * Usage:
 *   node scripts/test-oracle.mts                 # changes vs the default branch + working tree
 *   node scripts/test-oracle.mts --base HEAD~3   # against a different base
 *   node scripts/test-oracle.mts --files a.ts b  # explicit file list
 *   node scripts/test-oracle.mts --explain       # show why each spec was picked
 *   node scripts/test-oracle.mts --json          # machine-readable
 *   node scripts/test-oracle.mts --run unit      # run the recommended unit subset
 *   node scripts/test-oracle.mts --run e2e       # run the recommended e2e subset
 *   node scripts/test-oracle.mts --plan          # CI plan (see .github/workflows/ci.yml)
 *
 * CI gating (.github/workflows/ci.yml `precheck` job): on a pull_request the
 * `--plan` output thins the e2e tier to the affected specs only when confidence
 * is HIGH. Broad/LOW-confidence plans run the full suite before merge. A push
 * to main is cheap because the PR commit was already gated; nightly runs full.
 *
 * `--plan` also emits a UNIT plan (`unit_mode` / `unit_specs`). CI applies it
 * only to a PR that targets another PR's branch — a stacked layer that cannot
 * merge yet — so every PR that can actually reach trunk still runs the whole
 * suite under the coverage ratchet. See {@link computeUnitPlan}.
 */
import { isDirectExecution } from './lib/direct-execution.mts'
import { execFileSync } from 'node:child_process'
import { manifestChangedPaths } from './lib/screenshot-git.mts'
import { parseScreenshotManifest, SCREENSHOT_MANIFEST } from './lib/screenshot-manifest.mts'
import { producerPatterns } from './lib/screenshot-producers.mts'
import { nativeScreenshotOutputs } from './lib/native-screenshot-outputs.mts'
import { parseSmokeInventory } from './lib/smoke-inventory.mts'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { safeJsonParse } from './lib/safe-json.mts'

const ROOT = process.cwd()
const E2E_DIR = 'tests/e2e'
const E2E_GLOB_EXCLUDE = new Set(['agent-eval-drive.e2e.ts']) // excluded by wdio.conf.ts

// Files whose change plausibly affects (almost) every spec. Changing one of
// these flips the recommendation to "run everything" rather than a subset.
// Exported so the shadow-mode rendering-input identity
// (scripts/lib/screenshot-identity.mts) hashes the same global inputs the
// selector treats as render-affecting, instead of keeping a second list.
export const BROAD_PATTERNS: readonly RegExp[] = [
  /^wdio\..*\.ts$/,
  /^tests\/e2e\/helpers\//,
  /^tests\/e2e\/helpers\.ts$/,
  /^tests\/e2e\/electron-shell\//,
  /^tests\/e2e\/fixtures\//,
  /^tests\/e2e\/scenarios\//,
  /^tests\/e2e\/smoke-inventory\.json$/,
  /^tests\/demo\//,
  /^package(-lock)?\.json$/,
  // pnpm resolves dependencies from these, not package-lock.json. A pin through
  // `overrides`, a patched dependency or a lockfile-only bump changes shipped
  // code without touching a source file the selector or import graph can see.
  /^pnpm-(lock|workspace)\.yaml$/,
  /^\.npmrc$/,
  /^tsconfig.*\.json$/,
  /^scripts\/(build|dev|run-tests)\.mts$/,
  /^src\/renderer\/index\.html$/,
  /^src\/renderer\/(main|app|bootstrap)\.ts$/,
  /^src\/renderer\/demo\//,
  /^src\/shared\/demo-scenarios\.ts$/,
  // Only the stylesheets every surface depends on: the entry, tokens, themes and
  // the shared primitives. The per-feature sheets beside them in styles/global/
  // (roadmap.css, tool-cards.css, …) are mapped by selector like any other file,
  // and a sheet whose selectors no spec uses is unmapped, so it is LOW confidence
  // and still runs the full suite.
  /^src\/renderer\/styles\/(global|tokens|themes)\.css$/,
  /^src\/renderer\/styles\/global\/(base|icons|ui|layout|forms)\.css$/,
  /^src\/preload\//,
  /^src\/shared\/store\//,
  /^src\/main\/index\.ts$/,
  /^src\/main\/ipc\/index\.ts$/,
]

// Generic selector tokens so common they'd match nearly any file; ignored as
// the *sole* reason to select a spec (they still ride along with a real match).
export const SELECTOR_STOPLIST = new Set([
  'is-active',
  'active',
  'hidden',
  'disabled',
  'open',
  'selected',
  'visible',
  'error',
  'hide',
  'show',
])

const HELP = `test oracle — recommend which tests to run for your changes

Usage: node scripts/test-oracle.mts [options]   (or: npm run oracle -- [options])

Options:
  --base <ref>     compare against this ref (default: the remote's default branch)
  --files <a b…>   use an explicit file list instead of git
  --explain        show why each test was selected
  --json           machine-readable output
  --plan           emit a CI plan (mode=/count=/specs=) for $GITHUB_OUTPUT
  --refresh        plan bounded base-change revalidation; never runs a full suite
  --tested-base <ref>  target SHA used by the previous successful PR validation
  --tested-candidate <ref>  combined commit used by that previous validation
  --tested-pr-head <ref>  source SHA recorded by that previous validation
  --pr-head <ref>  source PR head for --refresh (required)
  --candidate <ref>  fresh combined candidate for --refresh (default: HEAD)
  --list-ci-specs   list the full CI e2e suite, retaining configured exclusions
  --ci-shard <i>/<n>  list shard i of n, balanced by recorded spec durations
  --specs <a b…>   with --ci-shard: shard these specs instead of the full suite
  --run <tier>     run the recommendation: e2e (default) | unit | all
  --help           show this help

Confidence: HIGH = changes mapped to tests; LOW = unmapped src changes the
e2e subset may miss (run all to be safe); broad = a cross-cutting file changed.`

type Args = {
  base: string
  /** Whether `--base` was given, so a guessed base is only warned about when it was guessed. */
  baseExplicit: boolean
  files: string[] | null
  explain: boolean
  json: boolean
  plan: boolean
  listCiSpecs: boolean
  ciShard: { index: number; total: number } | null
  specs: string[] | null
  run: 'e2e' | 'unit' | 'all' | null
  refresh: boolean
  testedBase: string | null
  testedCandidate: string | null
  testedPrHead: string | null
  prHead: string | null
  candidate: string
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    base: defaultBase(),
    baseExplicit: false,
    files: null,
    explain: false,
    json: false,
    plan: false,
    listCiSpecs: false,
    ciShard: null,
    specs: null,
    run: null,
    refresh: false,
    testedBase: null,
    testedCandidate: null,
    testedPrHead: null,
    prHead: null,
    candidate: 'HEAD',
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      console.log(HELP)
      process.exit(0)
    } else if (arg === '--base') {
      a.base = argv[++i] ?? a.base
      a.baseExplicit = true
    } else if (arg === '--refresh') a.refresh = true
    else if (arg === '--tested-base') a.testedBase = argv[++i] ?? null
    else if (arg === '--tested-candidate') a.testedCandidate = argv[++i] ?? null
    else if (arg === '--tested-pr-head') a.testedPrHead = argv[++i] ?? null
    else if (arg === '--pr-head') a.prHead = argv[++i] ?? null
    else if (arg === '--candidate') a.candidate = argv[++i] ?? 'HEAD'
    else if (arg === '--explain') a.explain = true
    else if (arg === '--json') a.json = true
    else if (arg === '--plan') a.plan = true
    else if (arg === '--list-ci-specs') a.listCiSpecs = true
    else if (arg === '--ci-shard') {
      const m = /^(\d+)\/(\d+)$/.exec(argv[++i] ?? '')
      const index = Number(m?.[1])
      const total = Number(m?.[2])
      if (!m || index < 1 || index > total) {
        console.error('--ci-shard expects <i>/<n> with 1 <= i <= n')
        process.exit(2)
      }
      a.ciShard = { index, total }
    } else if (arg === '--specs') {
      const specs: string[] = []
      a.specs = specs
      while (argv[i + 1] !== undefined && !argv[i + 1]?.startsWith('--'))
        specs.push(argv[++i] ?? '')
    } else if (arg === '--run') {
      const v = argv[i + 1]
      a.run = v === 'unit' || v === 'all' ? (++i, v) : 'e2e'
    } else if (arg === '--files') {
      const files: string[] = []
      a.files = files
      let next = argv[i + 1]
      while (next !== undefined && !next.startsWith('--')) {
        files.push(next)
        i++
        next = argv[i + 1]
      }
    }
  }
  return a
}

function git(args: string[]): string {
  try {
    // stderr ignored: every call here is best-effort (a missing ref is a normal
    // outcome, not something to print a git fatal about mid-report).
    return execFileSync('git', args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return ''
  }
}

/** `origin/HEAD` resolved, or null when the clone never set it. */
export function resolvedRemoteHead(): string | null {
  return git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).trim() || null
}

/**
 * The base a local run diffs against: the remote's default branch, resolved
 * from `origin/HEAD`. Hard-coding one branch name mis-scopes every branch cut
 * from a different default — the diff picks up every commit that default is
 * ahead by, which reads as a broad change and recommends the full suite, so
 * the subset silently stops being a subset.
 *
 * A shallow or `--no-tags` clone may have no `origin/HEAD` at all. There is no
 * way to learn the real default offline, so we keep the historical
 * `origin/main` rather than guess, and {@link report} says so — an unnoticed
 * wrong base is exactly the failure this function exists to prevent. CI never
 * relies on any of it; it passes `--base <sha>` explicitly.
 */
export function defaultBase(): string {
  return resolvedRemoteHead() ?? 'origin/main'
}

/**
 * Changed files: committed-vs-base ∪ staged ∪ unstaged ∪ untracked — or `null`
 * when `base` has no merge-base with HEAD (unresolvable, unrelated after a
 * force-push, or cut off by a shallow fetch). Without one the committed change
 * is UNKNOWN, not empty: callers must fail closed rather than plan from the
 * working tree alone, which would read as "nothing changed".
 */
export function changedFiles(
  base: string,
  baseSelectorHosts?: Map<string, string>,
): string[] | null {
  const set = new Set<string>()
  const mergeBase = git(['merge-base', 'HEAD', base]).trim()
  if (!mergeBase) return null
  // A moved selector host has two relevant paths, not just the destination.
  const diff = ['diff', '--name-only', ...(baseSelectorHosts ? ['--no-renames'] : [])]
  for (const f of git([...diff, mergeBase]).split('\n')) add(f)
  for (const f of git([...diff, 'HEAD']).split('\n')) add(f)
  for (const f of git([...diff, '--cached']).split('\n')) add(f)
  for (const line of git(['ls-files', '--others', '--exclude-standard']).split('\n')) add(line)
  function add(f: string): void {
    const t = f.trim()
    if (t) set.add(t)
  }
  // Deleted paths still affect their old consumers. They must not disappear
  // from the change set merely because the current tree cannot read them.
  if (set.has(SCREENSHOT_MANIFEST))
    for (const path of manifestChangedPaths(mergeBase, undefined, ROOT)) set.add(path)
  if (baseSelectorHosts)
    for (const file of set)
      if (isSelectorHost(file)) {
        const body = git(['show', `${mergeBase}:${file}`])
        if (body) baseSelectorHosts.set(file, body)
      }
  return [...set]
}

function walk(dir: string, out: string[] = []): string[] {
  const abs = join(ROOT, dir)
  if (!existsSync(abs)) return out
  for (const name of readdirSync(abs)) {
    const rel = `${dir}/${name}`
    const st = statSync(join(ROOT, rel))
    if (st.isDirectory()) walk(rel, out)
    else out.push(rel)
  }
  return out
}

export function read(rel: string): string {
  try {
    return readFileSync(join(ROOT, rel), 'utf8')
  } catch {
    return ''
  }
}

/** Read-only source view; refresh planning uses immutable Git trees. */
export type OracleFiles = {
  paths: (dir: string) => string[]
  read: (path: string) => string
  exists: (path: string) => boolean
}

const workingTree: OracleFiles = {
  paths: (dir) => walk(dir),
  read,
  exists: (path) => existsSync(join(ROOT, path)),
}

/** Specs wdio.ci.conf.ts excludes from the CI gate (flaky/heavy/network). */
export function ciExcludedSpecs(tree: OracleFiles = workingTree): Set<string> {
  const out = new Set<string>()
  for (const m of tree
    .read('wdio.ci.conf.ts')
    .matchAll(/['"]\.\/(tests\/e2e\/[^'"]+\.e2e\.ts)['"]/g))
    if (m[1] !== undefined) out.add(m[1])
  return out
}

/** The full CI e2e suite: every spec wdio would glob, minus wdio.ci.conf.ts excludes. */
export function listCiSpecs(tree: OracleFiles = workingTree): string[] {
  const excluded = ciExcludedSpecs(tree)
  return listSpecs(tree).filter((spec) => !excluded.has(spec))
}

/**
 * Median seconds each spec took in recent CI e2e shards, written by
 * `scripts/e2e-shard-weights.mts`. Only relative sizes matter: they decide which
 * shard a spec lands on, never whether it may run or how long it may take.
 */
export const SHARD_WEIGHTS_FILE = 'scripts/e2e-shard-weights.json'
function decodeShardWeights(value: unknown): Map<string, number> | null {
  if (typeof value !== 'object' || value === null || !('seconds' in value)) return null
  const { seconds } = value
  if (typeof seconds !== 'object' || seconds === null) return null
  const out = new Map<string, number>()
  for (const [spec, secs] of Object.entries(seconds)) {
    if (typeof secs !== 'number' || !(secs >= 0)) return null
    out.set(spec, secs)
  }
  return out
}

export function readShardWeights(): Map<string, number> {
  const weights = safeJsonParse(read(SHARD_WEIGHTS_FILE), decodeShardWeights)
  if (!weights) throw new Error(`${SHARD_WEIGHTS_FILE} is missing or malformed`)
  return weights
}

/**
 * Per-spec cost wdio adds between one spec's PASSED and the next spec's
 * RUNNING (session teardown and Electron relaunch): ~1.3 s on CI runners.
 */
const SPEC_OVERHEAD_SECONDS = 1.3

/**
 * Split `specs` into `total` shards with similar expected runtime: longest
 * spec first, each onto the currently lightest shard (LPT). Round-robin by
 * count let one shard collect the slow specs, and every added spec reshuffled
 * which shard that was. A spec with no recorded duration costs the median of
 * the recorded ones, so new specs are spread rather than piled up. Ties break
 * by path and shard order, so every shard computes the same partition. Each
 * shard keeps the input order.
 */
export function assignShards(
  specs: readonly string[],
  total: number,
  seconds: ReadonlyMap<string, number>,
): string[][] {
  const known = [...seconds.values()].sort((a, b) => a - b)
  const fallback = known.length > 0 ? (known[Math.floor(known.length / 2)] ?? 0) : 0
  const cost = (spec: string): number => (seconds.get(spec) ?? fallback) + SPEC_OVERHEAD_SECONDS
  const order = new Map(specs.map((spec, index) => [spec, index]))
  const loads = Array.from({ length: total }, () => 0)
  const shards = Array.from({ length: total }, (): string[] => [])
  const byCost = [...order.keys()].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b))
  for (const spec of byCost) {
    let lightest = 0
    for (let i = 1; i < total; i++) if ((loads[i] ?? 0) < (loads[lightest] ?? 0)) lightest = i
    loads[lightest] = (loads[lightest] ?? 0) + cost(spec)
    shards[lightest]?.push(spec)
  }
  return shards.map((shard) => shard.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)))
}

export type CiPlan = { mode: 'full' | 'subset' | 'skip'; specs: string[]; count: number }

/**
 * Decide how much of the e2e tier a change needs:
 *   full   — run the whole sharded suite (default / safe)
 *   subset — run only `specs` (CI distributes them across the shards)
 *   skip   — nothing e2e-relevant changed
 *
 * Only specs the CI gate actually runs (minus wdio.ci.conf.ts excludes) are
 * considered. LOW confidence and broad changes fall back to `full` so the gate
 * never trusts a partial map; a subset above half the runnable suite isn't
 * worth a partial run either, so it also goes `full`.
 */
export function computePlan(sel: Selection): CiPlan {
  const excluded = ciExcludedSpecs()
  const runnableAll = sel.specs.filter((s) => !excluded.has(s))
  const runnable = sel.selectedE2e.filter((s) => !excluded.has(s))
  let mode: CiPlan['mode']
  let specs: string[] = []
  if (sel.broad || sel.confidence === 'low') mode = 'full'
  else if (runnable.length === 0) mode = 'skip'
  else if (runnable.length > Math.ceil(runnableAll.length / 2)) mode = 'full'
  else {
    mode = 'subset'
    specs = runnable
  }
  return { mode, specs, count: mode === 'full' ? runnableAll.length : specs.length }
}

export type UnitPlan = { mode: 'full' | 'subset' | 'skip'; tests: string[]; count: number }

/**
 * Longest `unit_specs=` line the plan will emit before giving up and running the
 * whole suite. The list crosses into CI through `$GITHUB_OUTPUT` and back out as
 * an argv, so an unbounded subset trades one bounded cost (the full suite) for
 * an unbounded one. The `> half` rule below already caps the count; this caps
 * the bytes for a subset of unusually long paths.
 */
const UNIT_SPECS_MAX_CHARS = 16_000

/**
 * Changes that cannot reach a unit test by any route the runner has. Kept
 * deliberately tiny and prefix-anchored: `docs/` and Markdown are read by humans,
 * never imported or loaded at runtime. Anything else — including `.github/`,
 * `schemas/`, and every fixture directory — is NOT listed, because a JSON or YAML
 * file a test reads from disk is invisible to the import graph and must keep
 * falling through to `full`.
 */
const DOCS_ONLY_PATTERNS: RegExp[] = [/^docs\//, /\.md$/, /^LICENSE$/, /^\.github\/[A-Z_]+\.md$/]

/**
 * Markdown a unit test parses (scripts/third-party-notices.test.ts checks the
 * notices against the shipped dependency set), so an edit to it is not docs-only.
 */
const TEST_READ_DOCS: ReadonlySet<string> = new Set(['THIRD_PARTY_NOTICES.md'])

/** True when every changed file is documentation the unit suite cannot observe. */
export function isDocsOnlyChange(changed: string[]): boolean {
  return (
    changed.length > 0 &&
    changed.every((f) => !TEST_READ_DOCS.has(f) && DOCS_ONLY_PATTERNS.some((re) => re.test(f)))
  )
}

/**
 * Decide how much of the UNIT tier a change needs. Unit selection is exact in a
 * way e2e selection is not: a unit test is chosen because it transitively
 * imports a changed file, so the import graph — not the selector-vocabulary
 * heuristic — is the whole mapping. That is why `confidence` / `unmapped` (which
 * `computeSelection` documents as being about the e2e tier specifically) play no
 * part here.
 *
 *   full   — the safe default, and what an EMPTY selection means. No unit test
 *            importing a changed file is the same evidence as a fixture, JSON
 *            snapshot, or config the graph cannot see, so it must not thin.
 *   subset — run only `tests` (the tests that reach the diff).
 *   skip   — docs-only, the one change shape no unit test can observe.
 *
 * This mirrors {@link unitCommandArgs}, which the local `--run unit` path has
 * always used; CI now reads the same policy instead of always running all of it.
 */
export function computeUnitPlan(sel: Selection): UnitPlan {
  const all = sel.unitTests
  const selected = sel.selectedUnit
  if (isDocsOnlyChange(sel.changed)) return { mode: 'skip', tests: [], count: 0 }
  if (sel.broad || selected.length === 0 || selected.length > Math.ceil(all.length / 2))
    return { mode: 'full', tests: [], count: all.length }
  if (selected.join(' ').length > UNIT_SPECS_MAX_CHARS)
    return { mode: 'full', tests: [], count: all.length }
  return { mode: 'subset', tests: selected, count: selected.length }
}

/** Emit the plan as `key=value` lines (ready for $GITHUB_OUTPUT). */
function emitCiPlan(sel: Selection): void {
  const { mode, specs, count } = computePlan(sel)
  process.stdout.write(`mode=${mode}\n`)
  process.stdout.write(`count=${String(count)}\n`)
  process.stdout.write(`specs=${specs.join(' ')}\n`)
  const unit = computeUnitPlan(sel)
  process.stdout.write(`unit_mode=${unit.mode}\n`)
  process.stdout.write(`unit_count=${String(unit.count)}\n`)
  process.stdout.write(`unit_specs=${unit.tests.join(' ')}\n`)
}

// ── Selector vocabulary ──────────────────────────────────────────────────────
export type Token = { kind: 'id' | 'cls' | 'txt'; value: string }

// File extensions / generic words that look like classes in a path but never
// identify a DOM node — dropped so import strings don't pollute the vocabulary.
const TOKEN_STOPLIST = new Set([
  'ts',
  'tsx',
  'mts',
  'js',
  'mjs',
  'json',
  'css',
  'html',
  'md',
  'png',
  'svg',
  'e2e',
  'test',
  'spec',
])

/**
 * Extract DOM selector / aria-label / title tokens a spec depends on. Only the
 * arguments of selector calls (`$`, `$$`, `querySelector(All)`, `closest`,
 * `matches`, `getElementById`) are scanned, so import paths like
 * `'./helpers/x.ts'` never leak a bogus `.ts` class token.
 */
export function extractSpecTokens(src: string): Token[] {
  const tokens = new Map<string, Token>()
  const push = (kind: Token['kind'], value: string): void => {
    if (!value || TOKEN_STOPLIST.has(value)) return
    if (!tokens.has(kind + value)) tokens.set(kind + value, { kind, value })
  }
  const selectorCall =
    /(?:\$\$?|querySelector(?:All)?|closest|matches)\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g
  let m: RegExpExecArray | null
  while ((m = selectorCall.exec(src))) {
    const sel = m[2]
    if (sel === undefined || sel.includes('/')) continue // not a selector (path / url)
    for (const id of sel.matchAll(/#([A-Za-z][\w-]*)/g)) if (id[1] !== undefined) push('id', id[1])
    for (const cls of sel.matchAll(/\.([A-Za-z][\w-]*)/g))
      if (cls[1] !== undefined) push('cls', cls[1])
    for (const at of sel.matchAll(/(?:aria-label|title|data-[\w-]+)=["']([^"']+)["']/g))
      if (at[1] !== undefined) push('txt', at[1])
  }
  // getElementById('x') — id without the leading '#'.
  for (const g of src.matchAll(/getElementById\(\s*['"]([\w-]+)['"]/g))
    if (g[1] !== undefined) push('id', g[1])
  return [...tokens.values()]
}

/**
 * Reference-screenshot filenames a spec writes. Only a PNG passed to a
 * `saveScreenshot` / `save*Screenshot(...)` call counts — a `.png` literal used
 * as a test fixture (e.g. `clickChange('staged.png')`) is not a committed
 * reference shot and must not map the spec to one. A `const NAME = 'foo.png'`
 * alias passed by name (e.g. `saveAppScreenshot(SCREENSHOT)`) is resolved.
 */
export function extractSpecScreenshots(src: string): string[] {
  const out = new Set<string>()
  // const NAME = 'foo.png' aliases (UPPER_SNAKE consts hold the filename).
  const aliases = new Map<string, string>()
  for (const m of src.matchAll(/\b([A-Z][A-Z0-9_]*)\s*=\s*['"`]([\w-]+\.png)['"`]/g))
    if (m[1] !== undefined && m[2] !== undefined) aliases.set(m[1], m[2])
  // save…Screenshot( … 'foo.png' … ) — literal filename anywhere in the call
  // args (covers helper calls and `browser.saveScreenshot(join(DIR, 'x.png'))`).
  for (const m of src.matchAll(/save\w*Screenshot\(\s*[^)]*?['"`]([\w-]+\.png)['"`]/g))
    if (m[1] !== undefined) out.add(m[1])
  // save…Screenshot(NAME) — filename supplied via a const alias.
  for (const m of src.matchAll(/save\w*Screenshot\(\s*([A-Z][A-Z0-9_]*)\s*\)/g)) {
    const name = m[1]
    const f = name !== undefined ? aliases.get(name) : undefined
    if (f) out.add(f)
  }
  return [...out]
}

/**
 * The predicate behind {@link fileContainsToken}, built once per token so a
 * caller matching one token against many files (the rendering-input identity)
 * shares the oracle's exact matching rules without rebuilding the RegExp.
 */
export function tokenMatcher(tok: Token): (body: string) => boolean {
  if (tok.kind === 'txt') return (body) => body.includes(tok.value)
  // id/class: word-bounded so `pane` doesn't match `pane-files`.
  const esc = tok.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![\\w-])${esc}(?![\\w-])`)
  return (body) => re.test(body)
}

/** Does a (source/css/html) file body contain a token's literal name? */
export function fileContainsToken(body: string, tok: Token): boolean {
  return tokenMatcher(tok)(body)
}

// ── Import graph ─────────────────────────────────────────────────────────────
const CODE_EXTS = ['.ts', '.mts', '.tsx', '.js', '.mjs']

/**
 * Source locations for the real workspace packages plus the remaining
 * app-internal `@shared` alias. The oracle resolves imports statically instead
 * of walking node_modules symlinks; without these mappings, a package import is
 * a dead end in the graph and a change under `packages/` maps to no test.
 */
const PACKAGE_ALIASES: [prefix: string, dir: string][] = [
  ['@shared/', 'src/shared/'],
  ['@copse/agent/', 'packages/agent/src/'],
  ['@copse/hooks-dialects/', 'packages/hooks-dialects/src/'],
  ['@copse/llm/', 'packages/llm/src/'],
  ['@copse/plan-usage/', 'packages/plan-usage/src/'],
  ['@copse/plugin-sdk/', 'packages/plugin-sdk/src/'],
  ['@copse/procwatch/', 'packages/procwatch/src/'],
  ['@copse/shell-guard/', 'packages/shell-guard/src/'],
  ['@copse/std/', 'packages/std/src/'],
  ['@copse/store-kit/', 'packages/store-kit/src/'],
  ['@copse/thread-store/', 'packages/thread-store/src/'],
]

/** Bare package specifiers (no subpath) — resolve to the package entry point. */
const PACKAGE_ENTRIES: Record<string, string> = {
  '@copse/agent': 'packages/agent/src/index',
  '@copse/llm': 'packages/llm/src/index',
  '@copse/plan-usage': 'packages/plan-usage/src/index',
}

function resolveImport(fromRel: string, spec: string, tree: OracleFiles): string | null {
  let baseRel: string
  const entry = PACKAGE_ENTRIES[spec]
  const alias = PACKAGE_ALIASES.find(([prefix]) => spec.startsWith(prefix))
  if (entry !== undefined) baseRel = entry
  else if (alias) baseRel = alias[1] + spec.slice(alias[0].length)
  else if (spec.startsWith('.')) {
    const abs = resolve(join(ROOT, fromRel), '..', spec)
    baseRel = relative(ROOT, abs)
  } else return null // bare third-party import
  baseRel = baseRel.replace(/\\/g, '/')
  // A .json specifier (e.g. the provider catalog imported by @copse/llm) is an
  // exact path — resolve it as-is so data-file edits map to the tests that
  // exercise them instead of silently falling out of the graph.
  if (baseRel.endsWith('.json')) return tree.exists(baseRel) ? baseRel : null
  baseRel = baseRel.replace(/\.(ts|mts|tsx|js|mjs)$/, '')
  for (const ext of CODE_EXTS) if (tree.exists(baseRel + ext)) return baseRel + ext
  for (const ext of CODE_EXTS)
    if (tree.exists(`${baseRel}/index${ext}`)) return `${baseRel}/index${ext}`
  return null
}

// One process never sees a file change under it, so a file's resolved imports
// are computed once. Without this every `reachableFiles` walk re-read and
// re-resolved the whole shared graph: `check:oracle`, which calls
// `computeSelection` once per invariant, took ~3 minutes of every CI precheck.
const directImportsCaches = new WeakMap<OracleFiles, Map<string, ModuleImports>>()

/**
 * `import type …` and `export type … from`: erased before the code runs, so the
 * module they name is not loaded. `import { type A }` is not matched: with no
 * value names it can still compile to a side-effect import. Nor is a default
 * import named `type` (`import type from …`), since `from` must follow the names.
 */
const TYPE_ONLY_MODULE_STATEMENT =
  /\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*\s+as\s+[\w$]+|\*|[\w$]+)\s*from\s*['"][^'"]+['"]/g
const MODULE_SPECIFIER = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/g

type ModuleImports = {
  /** Modules this file loads when it runs. */
  runtime: string[]
  /** Modules it names only in `import type` / `export type … from`. */
  typeOnly: string[]
}

function resolvedSpecifiers(rel: string, source: string, tree: OracleFiles): string[] {
  const out: string[] = []
  for (const m of source.matchAll(MODULE_SPECIFIER)) {
    if (m[1] === undefined) continue
    const resolved = resolveImport(rel, m[1], tree)
    if (resolved) out.push(resolved)
  }
  return out
}

function directImports(rel: string, tree: OracleFiles): ModuleImports {
  let directImportsCache = directImportsCaches.get(tree)
  if (!directImportsCache) {
    directImportsCache = new Map()
    directImportsCaches.set(tree, directImportsCache)
  }
  const cached = directImportsCache.get(rel)
  if (cached) return cached
  const typeOnlyStatements: string[] = []
  const runtimeSource = tree.read(rel).replace(TYPE_ONLY_MODULE_STATEMENT, (statement) => {
    typeOnlyStatements.push(statement)
    return ' '.repeat(statement.length)
  })
  const imports = {
    runtime: resolvedSpecifiers(rel, runtimeSource, tree),
    typeOnly: resolvedSpecifiers(rel, typeOnlyStatements.join('\n'), tree),
  }
  directImportsCache.set(rel, imports)
  return imports
}

/**
 * Transitive set of local files reachable from `entry` (excluding itself).
 *
 * `followTypeImports: false` is for a unit test: it runs exactly what it
 * imports, and a module it reaches only through another module's `import type`
 * is never loaded, so a change there cannot change its result. Following those
 * tied a shared types file, and whatever a barrel re-exports, to hundreds of
 * unit tests. The test's own type-only imports are still followed: a test that
 * names a type is usually about it, and a pure types file would otherwise map
 * to no test and fall back to the full suite.
 *
 * An e2e spec tests the running app instead, and its imports, type-only ones
 * included, stand in for the app code it observes (the classifier settings spec
 * names `classifier-service.ts` only as a type), so spec selection and
 * screenshot identity follow them all.
 */
export function reachableFiles(
  entry: string,
  cache: Map<string, Set<string>>,
  tree: OracleFiles = workingTree,
  followTypeImports = true,
): Set<string> {
  const cached = cache.get(entry)
  if (cached) return cached
  const seen = new Set<string>()
  const stack = [entry]
  while (stack.length) {
    const cur = stack.pop()
    if (cur === undefined) break
    const imports = directImports(cur, tree)
    const deps =
      followTypeImports || cur === entry
        ? [...imports.runtime, ...imports.typeOnly]
        : imports.runtime
    for (const dep of deps) {
      if (!seen.has(dep)) {
        seen.add(dep)
        stack.push(dep)
      }
    }
  }
  cache.set(entry, seen)
  return seen
}

// ── Selection ────────────────────────────────────────────────────────────────
export type Selection = {
  changed: string[]
  /** No merge-base with the base, so `changed` is unknown and the run is broad. */
  baseUnknown: boolean
  broad: boolean
  broadHits: string[]
  confidence: 'high' | 'low' | 'broad'
  unmapped: string[]
  specs: string[]
  unitTests: string[]
  selectedE2e: string[]
  selectedUnit: string[]
  e2eReasons: Map<string, string[]>
  unitReasons: Map<string, string[]>
}

/** Runnable e2e specs (the wdio.conf.ts glob minus its one exclude). */
export function listSpecs(tree: OracleFiles = workingTree): string[] {
  return tree
    .paths(E2E_DIR)
    .filter((f) => f.endsWith('.e2e.ts') && !E2E_GLOB_EXCLUDE.has(f.replace(`${E2E_DIR}/`, '')))
    .sort()
}

/**
 * Unit test files (selected via the import graph). Must stay the same universe
 * `scripts/run-tests.mts` bundles — `src`, the workspace packages, and the
 * build scripts — or the "N / total" the oracle reports is measured against a
 * suite smaller than the one `npm test` actually runs.
 */
export function listUnitTests(tree: OracleFiles = workingTree): string[] {
  return [...tree.paths('src'), ...tree.paths('packages'), ...tree.paths('scripts')]
    .filter((f) => f.endsWith('.test.ts'))
    .filter((f) => !f.startsWith('packages/') || /^packages\/[^/]+\/src\//.test(f))
    .sort()
}

/** Shipped source the selector vocabulary resolves against (no test files). */
export function listSourceFiles(tree: OracleFiles = workingTree): string[] {
  return tree
    .paths('src')
    .filter(
      (f) =>
        (CODE_EXTS.some((e) => f.endsWith(e)) || f.endsWith('.css') || f.endsWith('.html')) &&
        !f.endsWith('.test.ts') &&
        !f.endsWith('.e2e.ts'),
    )
}

/**
 * Unit tests that read specs, fixtures or the CI spec list from disk instead of
 * importing them, so the import graph cannot tie a changed input to them. A PR
 * adding a spec beside a source edit got a unit subset without them, and the
 * unweighted-spec limit failed only in the full suite. They join a subset the
 * graph already chose; a change the graph cannot see at all still runs
 * everything. `tests/demo/` and `tests/e2e/{helpers,fixtures,scenarios}/` are
 * broad, so they are not listed.
 */
const E2E_SPEC = /^tests\/e2e\/.+\.e2e\.ts$/
const SCREENSHOT_MANIFEST_FILE = /^tests\/e2e\/screenshots\/manifest\.json$/
const E2E_SCREENSHOT_DIR = 'tests/e2e/screenshots'
const DISK_READERS: readonly {
  what: string
  tests: readonly string[]
  inputs: readonly RegExp[]
}[] = [
  {
    what: 'area-specific smoke selection and resize evidence',
    tests: ['scripts/test-oracle.test.ts'],
    inputs: [
      /^tests\/e2e\/smoke-inventory\.json$/,
      /^tests\/e2e\/acp-inline-visualization\.e2e\.ts$/,
    ],
  },
  {
    what: 'the CI spec list',
    tests: ['scripts/ci-workflow-invariants.test.ts', 'scripts/small-gate.test.ts'],
    inputs: [
      E2E_SPEC,
      /^scripts\/e2e-shard-weights\.json$/,
      /^tests\/e2e\/(exclusions|smoke-inventory)\.json$/,
    ],
  },
  {
    what: 'the screenshots specs save',
    tests: ['scripts/screenshot-producers.test.ts', 'scripts/readme-screenshots.test.ts'],
    inputs: [E2E_SPEC, SCREENSHOT_MANIFEST_FILE],
  },
  {
    what: 'the README screenshots',
    tests: ['scripts/readme-screenshots.test.ts'],
    inputs: [/^README\.md$/],
  },
  {
    what: 'the executable mock fixtures',
    tests: ['scripts/check-mock-fixtures.test.ts'],
    inputs: [
      /^tests\/e2e\/.+\.(?:[mc]?[jt]s|json)$/,
      /^src\/main\/services\/acp\/.+\.test\.ts$/,
      /^benchmarks\/.+\.json$/,
    ],
  },
]

/**
 * Whether a changed file can select a spec by its selector vocabulary. Only
 * shipped source: test files carry selector strings of their own that would
 * otherwise pull in unrelated specs by coincidence.
 */
function isSelectorHost(f: string): boolean {
  return (
    /\.(ts|tsx|css|html)$/.test(f) &&
    f.startsWith('src/') &&
    !f.endsWith('.test.ts') &&
    !f.endsWith('.e2e.ts')
  )
}

/** A spec's selector tokens that `body` contains, minus the generic ones. */
function selectorHits(body: string, tokens: Token[]): Token[] {
  return tokens.filter((tok) => fileContainsToken(body, tok) && !SELECTOR_STOPLIST.has(tok.value))
}

/**
 * Map a set of changed files to the affected e2e specs and unit tests. `null`
 * (see {@link changedFiles}) means the change set is unknown: select everything.
 */
export function computeSelection(
  changedInput: string[] | null,
  tree: OracleFiles = workingTree,
  baseSelectorHosts?: ReadonlyMap<string, string>,
): Selection {
  const baseUnknown = changedInput === null
  const changed = (changedInput ?? []).map((f) => f.replace(/\\/g, '/'))
  const specs = listSpecs(tree)
  const unitTests = listUnitTests(tree)

  const specTokens = new Map<string, Token[]>()
  for (const s of specs) specTokens.set(s, extractSpecTokens(tree.read(s)))

  const importCache = new Map<string, Set<string>>()
  const specImports = new Map<string, Set<string>>()
  for (const s of specs) specImports.set(s, reachableFiles(s, importCache, tree))
  // Unit tests run what they import, so type-only imports are not edges for them.
  const unitImportCache = new Map<string, Set<string>>()
  const unitImports = new Map<string, Set<string>>()
  for (const t of unitTests) unitImports.set(t, reachableFiles(t, unitImportCache, tree, false))

  const broadHits = changed.filter((f) => BROAD_PATTERNS.some((re) => re.test(f)))
  const broad = baseUnknown || broadHits.length > 0

  // Reasons per spec / unit test (for --explain).
  const e2eReasons = new Map<string, string[]>()
  const unitReasons = new Map<string, string[]>()
  const addReason = (m: Map<string, string[]>, k: string, why: string): void => {
    const list = m.get(k) ?? []
    list.push(why)
    m.set(k, list)
  }

  // Files tied to the *e2e* tier (by selector or e2e import). Confidence is
  // about the e2e subset specifically, since that's the tier we want to thin —
  // a backend file covered only by unit tests is still an e2e blind spot.
  const e2eMappedFiles = new Set<string>()

  const inventoryPath = 'tests/e2e/smoke-inventory.json'
  const smokeAreas = tree.exists(inventoryPath)
    ? parseSmokeInventory(tree.read(inventoryPath)).areas
    : []
  for (const area of smokeAreas)
    for (const spec of area.affectedSmoke ?? []) {
      if (!specs.includes(spec)) throw new Error(`Unknown area smoke spec: ${spec}`)
      for (const file of changed)
        if (file.startsWith(area.prefix))
          addReason(e2eReasons, spec, `area smoke ${area.prefix} for ${file}`)
    }
  // A smoke is useful coverage, not evidence that every path in an area is
  // exercised. Preserve unmapped files and the existing LOW/full fallback.

  for (const f of changed) {
    // A changed test file selects itself.
    if (f.endsWith('.e2e.ts') && specs.includes(f)) {
      addReason(e2eReasons, f, 'spec file itself changed')
      e2eMappedFiles.add(f)
    }
    if (f.endsWith('.test.ts') && unitTests.includes(f))
      addReason(unitReasons, f, 'test file itself changed')

    // Import-graph: any spec/test that reaches this changed file.
    for (const s of specs)
      if (specImports.get(s)?.has(f) ?? false) {
        addReason(e2eReasons, s, `imports ${f}`)
        e2eMappedFiles.add(f)
      }
    for (const t of unitTests)
      if (unitImports.get(t)?.has(f) ?? false) addReason(unitReasons, t, `imports ${f}`)

    // Selector vocabulary: which specs' selectors appear in this changed file?
    if (isSelectorHost(f)) {
      const body = tree.read(f)
      const baseBody = baseSelectorHosts?.get(f)
      for (const s of specs) {
        const tokens = specTokens.get(s) ?? []
        const hits = selectorHits(body, tokens)
        if (hits.length) {
          addReason(
            e2eReasons,
            s,
            `selector ${hits.map((h) => `${h.kind}:${h.value}`).join(', ')} in ${f}`,
          )
          e2eMappedFiles.add(f)
        } else if (baseBody !== undefined) {
          const oldHits = selectorHits(baseBody, tokens)
          if (oldHits.length)
            addReason(
              e2eReasons,
              s,
              `removed selector ${oldHits.map((h) => `${h.kind}:${h.value}`).join(', ')} in ${f}`,
            )
          // A base-only hit must never promote an otherwise unmapped file to HIGH.
        }
      }
    }
  }

  // A changed reference hash selects the specs that save that shot, so the
  // branch renders it and the candidate filter can compare. Without this, a
  // hash edited in a commit that touches nothing else the spec reaches was
  // never rendered on its PR and merged unchecked (#4435).
  const changedShots = new Set(
    changed
      .filter((f) => f.startsWith(`${E2E_SCREENSHOT_DIR}/`) && f.endsWith('.png'))
      .map((f) => f.slice(`${E2E_SCREENSHOT_DIR}/`.length)),
  )
  if (changedShots.size > 0)
    for (const [spec, names] of specScreenshots(tree))
      for (const name of names)
        if (changedShots.has(name)) {
          addReason(e2eReasons, spec, `saves changed reference ${name}`)
          e2eMappedFiles.add(`${E2E_SCREENSHOT_DIR}/${name}`)
        }

  if (unitReasons.size > 0)
    for (const reader of DISK_READERS) {
      const inputs = changed.filter((f) => reader.inputs.some((re) => re.test(f)))
      if (inputs.length === 0) continue
      for (const t of reader.tests)
        if (unitTests.includes(t))
          addReason(unitReasons, t, `reads ${reader.what} from disk (${inputs.join(', ')})`)
    }

  const selectedE2e = broad ? specs : [...e2eReasons.keys()].sort()
  const selectedUnit = broad ? unitTests : [...unitReasons.keys()].sort()

  // e2e blind spots: shipped source (not tests) we couldn't tie to any spec.
  // Its runtime behaviour may drive an e2e flow that no selector exposes.
  const unmapped = changed.filter(
    (f) =>
      f.startsWith('src/') &&
      !f.endsWith('.test.ts') &&
      (CODE_EXTS.some((e) => f.endsWith(e)) || f.endsWith('.css') || f.endsWith('.html')) &&
      !e2eMappedFiles.has(f) &&
      !broadHits.includes(f),
  )
  const confidence: Selection['confidence'] = broad ? 'broad' : unmapped.length ? 'low' : 'high'

  return {
    changed,
    baseUnknown,
    broad,
    broadHits,
    confidence,
    unmapped,
    specs,
    unitTests,
    selectedE2e,
    selectedUnit,
    e2eReasons,
    unitReasons,
  }
}

// ── Reference-screenshot gate ────────────────────────────────────────────────

/** spec → the reference-screenshot filenames it (re)generates. */
export function specScreenshots(tree: OracleFiles = workingTree): Map<string, string[]> {
  const m = new Map<string, string[]>()
  for (const s of listSpecs(tree)) {
    const source = tree.read(s)
    const screenshots = extractSpecScreenshots(source)
    // Preserve existing helper discovery and add hash-audited native outputs.
    // Helpers such as saveSettingsSection do not match save*Screenshot calls.
    if (s.startsWith(`${E2E_DIR}/`)) screenshots.push(...nativeScreenshotOutputs(s, source))
    m.set(s, [...new Set(screenshots)])
  }
  return m
}

/** Reference screenshots the selected e2e specs (re)generate, sorted & unique. */
export function affectedScreenshots(sel: Selection, map = specScreenshots()): string[] {
  const out = new Set<string>()
  for (const s of sel.selectedE2e) for (const png of map.get(s) ?? []) out.add(png)
  return [...out].sort()
}

// ── Browser demo screenshots ─────────────────────────────────────────────────
const DEMO_DIR = 'tests/demo'

/** Browser demo specs (the wdio.demo.conf.ts glob). They save reference shots too. */
export function listDemoSpecs(tree: OracleFiles = workingTree): string[] {
  return tree
    .paths(DEMO_DIR)
    .filter((f) => f.endsWith('.demo.ts'))
    .sort()
}

/**
 * Fixture pages a demo bundles with esbuild rather than importing: a quoted
 * `tests/demo/helpers/….ts` entry point, or the name passed to
 * `buildDemoFixturePage`. Their imports are what the demo's page renders, so
 * they count as import roots alongside the spec.
 */
function demoFixtureEntries(src: string, tree: OracleFiles): string[] {
  const entries = new Set<string>()
  for (const m of src.matchAll(/['"`](tests\/demo\/helpers\/[\w./-]+\.ts)['"`]/g)) {
    if (m[1] !== undefined) entries.add(m[1])
  }
  for (const m of src.matchAll(/\bbuildDemoFixturePage\(\s*['"`]([\w-]+)['"`]/g)) {
    if (m[1] !== undefined) entries.add(`${DEMO_DIR}/helpers/${m[1]}.ts`)
  }
  return [...entries].filter((entry) => tree.exists(entry)).sort()
}

/**
 * Demo specs whose shots a change owns, by the rules computeSelection applies to
 * e2e specs: the spec itself changed, its imports reach a changed file, or one
 * of its selectors appears in changed shipped source. A broad change owns them
 * all. They stay out of `computeSelection` itself: `tests/demo/` is broad for
 * test selection, and CI renders every demo whenever the e2e tier runs, so
 * this only decides which demo shots the change owns.
 */
export function selectDemoSpecs(
  changed: string[],
  broad: boolean,
  tree: OracleFiles = workingTree,
): string[] {
  const demos = listDemoSpecs(tree)
  if (broad) return demos
  const importCache = new Map<string, Set<string>>()
  const hosts = changed.filter(isSelectorHost).map((f) => tree.read(f))
  return demos.filter((spec) => {
    if (changed.includes(spec)) return true
    const roots = [spec, ...demoFixtureEntries(tree.read(spec), tree)]
    if (roots.some((root) => changed.includes(root))) return true
    const imports = roots.map((root) => reachableFiles(root, importCache, tree))
    if (changed.some((f) => imports.some((reached) => reached.has(f)))) return true
    const tokens = extractSpecTokens(tree.read(spec))
    return hosts.some((body) => selectorHits(body, tokens).length > 0)
  })
}

/** Committed reference-screenshot names; none when the manifest is unreadable. */
function committedScreenshots(tree: OracleFiles): string[] {
  try {
    return Object.keys(parseScreenshotManifest(tree.read(SCREENSHOT_MANIFEST)).screenshots)
  } catch {
    return []
  }
}

/**
 * Reference shots the given demo specs save, sorted & unique. Demos capture
 * through local helpers and per-theme template names that
 * `extractSpecScreenshots` cannot read (mobile-companion passes each theme's
 * name to its own screenshot() helper), so a demo also owns the committed names
 * the producer rule (lib/screenshot-producers.mts) matches in its source. That
 * rule is loose, so a match never takes a name that another spec saves by its
 * exact filename: an e2e spec in `exactShots` (spec → names), or another demo.
 */
export function demoScreenshots(
  demos: string[],
  exactShots: ReadonlyMap<string, readonly string[]>,
  tree: OracleFiles = workingTree,
): string[] {
  if (demos.length === 0) return []
  const exact = new Map<string, readonly string[]>(exactShots)
  for (const spec of listDemoSpecs(tree)) exact.set(spec, extractSpecScreenshots(tree.read(spec)))
  const writers = new Map<string, Set<string>>()
  for (const [spec, names] of exact)
    for (const name of names) writers.set(name, (writers.get(name) ?? new Set()).add(spec))
  const committed = committedScreenshots(tree)
  const out = new Set<string>()
  for (const spec of demos) {
    for (const name of exact.get(spec) ?? extractSpecScreenshots(tree.read(spec))) out.add(name)
    const patterns = producerPatterns(tree.read(spec))
    for (const name of committed) {
      const savedElsewhere = [...(writers.get(name) ?? [])].some((writer) => writer !== spec)
      if (!savedElsewhere && patterns.some((re) => re.test(name))) out.add(name)
    }
  }
  return [...out].sort()
}

export type ScreenshotGate = {
  affected: string[] // reference PNGs the change's specs (re)generate
  updated: string[] // screenshot PNGs refreshed in this diff
  missing: string[] // affected − updated: presumed stale
  labeled: boolean // `update-screenshots` label present
  ok: boolean
}

/**
 * Hard gate (cheap lint tier — pure static analysis, no build/Electron/e2e):
 * if a diff touches UI that a committed reference screenshot covers (the oracle
 * maps it to a screenshot-producing spec) but the PNG wasn't refreshed in the
 * same diff, the shot is presumed stale. Reference shots are pixel-rendered on
 * the CI runner, so the sanctioned refresh path is letting CI render them into an
 * immutable artifact, reviewing it, and explicitly committing the intended
 * PNGs. The `update-screenshots` label forces a full refresh — a
 * labeled PR always passes. This static gate never reruns the e2e tier itself.
 *
 * Only files that can influence rendered output drive the gate: shipped source
 * (`src/**` and the workspace packages it bundles, `packages/**`), the e2e
 * harness/fixtures/specs (`tests/e2e/**`) and the browser demo specs and their
 * helpers (`tests/demo/**`), which own only the demo shots they reach (see
 * {@link selectDemoSpecs}). Root-level infra — a lockfile bump,
 * tsconfig, build scripts, wdio config — is broad for *test selection* but
 * cannot change a pixel, so it must not demand a full screenshot regen. (A
 * genuinely visual broad change like the shared base stylesheets or index.html
 * lives under `src/` and still fans out to every shot.)
 *
 * `affected` is also the ownership the candidate filter holds out-of-scope
 * renders against (lib/screenshot-scope.mts). A package change the oracle
 * selects specs for, such as the weekly intellect sync in
 * `packages/llm/src/model-intellect.generated.ts`, must own those specs' shots:
 * otherwise its re-render is held on its own PR, merges unreviewed, and shows up
 * as drift on every later PR that does own them. Demo specs save reference
 * shots into the same directory, so they own theirs by the same rules: on
 * #3949 a `src/mobile/app.css` change owned 193 e2e shots and none of the
 * mobile companion demo's.
 */
export function computeScreenshotGate(
  changed: string[],
  labeled: boolean,
  baseSelectorHosts?: ReadonlyMap<string, string>,
): ScreenshotGate {
  // A reference screenshot's hash cannot change a pixel. computeSelection maps
  // a changed reference to its producer spec so the e2e plan renders it, but
  // here that would make the PR own every sibling shot the spec saves, and
  // their unrelated drift would reach review as candidates. A hand-committed
  // shot is owned through the filter's branch check instead.
  const renderAffecting = changed.filter(
    (f) =>
      (f.startsWith('src/') || f.startsWith('packages/') || f.startsWith(`${E2E_DIR}/`)) &&
      !f.startsWith(`${E2E_SCREENSHOT_DIR}/`) &&
      !f.endsWith('.test.ts'),
  )
  const sel = computeSelection(renderAffecting, workingTree, baseSelectorHosts)
  const shots = specScreenshots()
  // Demo specs and their helpers live under tests/demo/, which owns only the
  // demos it reaches (see selectDemoSpecs), never every e2e shot.
  const demoChanged = [
    ...renderAffecting,
    ...changed.filter((f) => f.startsWith(`${DEMO_DIR}/`) && !f.endsWith('.test.ts')),
  ]
  const affected = [
    ...new Set([
      ...affectedScreenshots(sel, shots),
      ...demoScreenshots(selectDemoSpecs(demoChanged, sel.broad), shots),
    ]),
  ].sort()
  const updated = new Set(
    changed
      .filter((f) => f.startsWith(`${E2E_SCREENSHOT_DIR}/`) && f.endsWith('.png'))
      .map((f) => f.slice(`${E2E_SCREENSHOT_DIR}/`.length)),
  )
  const missing = affected.filter((p) => !updated.has(p))
  return {
    affected,
    updated: [...updated].sort(),
    missing,
    labeled,
    ok: labeled || missing.length === 0,
  }
}

export function selectChangesWithBase(base: string): Selection {
  const baseSelectorHosts = new Map<string, string>()
  return computeSelection(changedFiles(base, baseSelectorHosts), workingTree, baseSelectorHosts)
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.refresh) {
    if (
      !args.testedBase ||
      !args.testedCandidate ||
      !args.testedPrHead ||
      !args.prHead ||
      args.run ||
      args.files ||
      args.listCiSpecs ||
      args.ciShard ||
      args.specs
    ) {
      throw new Error(
        '--refresh requires --tested-base, --tested-candidate, --tested-pr-head and --pr-head; --run/--files/--list-ci-specs are not supported; --ci-shard/--specs are not supported',
      )
    }
    const { planRefresh, emitRefreshPlan } = await import('./lib/oracle-refresh.mts')
    const refresh = planRefresh({
      testedBase: args.testedBase,
      testedCandidate: args.testedCandidate,
      testedPrHead: args.testedPrHead,
      base: args.base,
      prHead: args.prHead,
      candidate: args.candidate,
    })
    if (args.plan) emitRefreshPlan(refresh)
    else console.log(JSON.stringify(refresh, null, 2))
    // A review result is not a successful validation or an empty test run.
    if (refresh.mode === 'review') process.exitCode = 2
    return
  }
  if (args.ciShard) {
    const { index, total } = args.ciShard
    const shards = assignShards(args.specs ?? listCiSpecs(), total, readShardWeights())
    const shard = shards[index - 1] ?? []
    if (shard.length > 0) console.log(shard.join('\n'))
    return
  }
  if (args.listCiSpecs) {
    console.log(listCiSpecs().join('\n'))
    return
  }
  const sel = args.files ? computeSelection(args.files) : selectChangesWithBase(args.base)

  if (args.plan) {
    emitCiPlan(sel)
    return
  }

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          base: args.base,
          changed: sel.changed,
          baseUnknown: sel.baseUnknown,
          broad: sel.broad,
          broadHits: sel.broadHits,
          confidence: sel.confidence,
          unmapped: sel.unmapped,
          e2e: { selected: sel.selectedE2e, total: sel.specs.length },
          unit: { selected: sel.selectedUnit, total: sel.unitTests.length },
        },
        null,
        2,
      ),
    )
  } else {
    report(args, sel)
  }

  if (args.run)
    runSelected(
      args.run,
      sel.broad,
      sel.selectedE2e,
      sel.selectedUnit,
      sel.specs.length,
      sel.unitTests.length,
    )
}

function report(args: Args, c: Selection): void {
  const dim = (s: string): string => `\x1b[2m${s}\x1b[0m`
  const bold = (s: string): string => `\x1b[1m${s}\x1b[0m`
  console.log(bold(`\nTest oracle — ${String(c.changed.length)} changed file(s)`))
  console.log(dim(`  base: ${args.base}`))
  if (args.files === null && !args.baseExplicit && resolvedRemoteHead() === null) {
    console.log(
      dim(
        `  ⚠️  origin/HEAD is unset, so the base is a guess. If your branch was cut\n` +
          `     from another branch the diff is too wide and this recommends too much.\n` +
          `     Fix once with \`git remote set-head origin --auto\`, or pass --base <ref>.`,
      ),
    )
  }
  if (c.baseUnknown) {
    console.log(
      `\n⚠️  No merge-base with ${args.base}, so the change set is unknown — recommend running EVERYTHING.\n` +
        dim('   Fetch the base (unshallowed) or pass --base <ref> for a scoped plan.'),
    )
  } else if (!c.changed.length) {
    console.log(dim('  (no changes detected vs base / working tree)'))
    return
  }

  if (c.broadHits.length) {
    console.log(`\n⚠️  Broad change — recommend running EVERYTHING:`)
    for (const f of c.broadHits) console.log(`    ${f}`)
  }

  const verdict =
    c.confidence === 'broad'
      ? '🔶 broad (full run recommended)'
      : c.confidence === 'low'
        ? '🔻 LOW — unmapped changes below; a subset may miss regressions'
        : '🟢 HIGH — all changes mapped to tests'
  console.log(`\nConfidence: ${verdict}`)
  if (c.unmapped.length) {
    console.log(dim('  Unmapped (no selector match, no importing test):'))
    for (const f of c.unmapped) console.log(dim(`    ${f}`))
  }

  // `--explain` is a request for the reasoning behind every pick, so it opts
  // out of the preview cap; the default listing stays short enough to read.
  // Uncapped, a change to a widely-imported module lists a few hundred paths
  // twice over, which buries the recommendation it is supposed to support.
  const preview = <T,>(items: T[]): T[] =>
    args.explain ? items : items.slice(0, LIST_PREVIEW_LIMIT)
  const printHidden = (total: number): void => {
    const hidden = args.explain ? 0 : total - LIST_PREVIEW_LIMIT
    if (hidden > 0) console.log(dim(`  … +${String(hidden)} more (--json for the full list)`))
  }

  console.log(`\ne2e: ${bold(String(c.selectedE2e.length))} / ${String(c.specs.length)} spec(s)`)
  for (const s of preview(c.selectedE2e)) {
    console.log(`  ${s.replace(`${E2E_DIR}/`, '')}`)
    if (args.explain)
      for (const why of dedupe(c.e2eReasons.get(s) ?? [])) console.log(dim(`      ${why}`))
  }
  printHidden(c.selectedE2e.length)

  console.log(
    `\nunit: ${bold(String(c.selectedUnit.length))} / ${String(c.unitTests.length)} test(s)`,
  )
  for (const t of preview(c.selectedUnit)) {
    console.log(`  ${t}`)
    if (args.explain)
      for (const why of dedupe(c.unitReasons.get(t) ?? [])) console.log(dim(`      ${why}`))
  }
  printHidden(c.selectedUnit.length)

  console.log(bold('\nRun:'))
  const unitArgs = unitCommandArgs(c.broad, c.selectedUnit, c.unitTests.length)
  if (unitArgs.length - 2 > UNIT_COMMAND_INLINE_LIMIT) {
    // Hundreds of paths on one line is not a command anyone reads or pastes.
    console.log(`  node scripts/test-oracle.mts --run unit`)
    console.log(dim(`    (runs the ${String(c.selectedUnit.length)} selected unit test files)`))
  } else {
    console.log(`  npm ${unitArgs.join(' ')}`)
  }
  if (unitArgs.length === 1 && c.selectedUnit.length === 0 && !c.broad)
    console.log(dim('    (no unit test maps to these changes — running the full suite)'))
  if (c.broad || c.selectedE2e.length === c.specs.length) {
    console.log('  npm run test:e2e')
  } else if (c.selectedE2e.length > UNIT_COMMAND_INLINE_LIMIT) {
    console.log(`  node scripts/test-oracle.mts --run e2e`)
    console.log(dim(`    (runs the ${String(c.selectedE2e.length)} selected spec(s))`))
  } else if (c.selectedE2e.length) {
    console.log(`  npx wdio run wdio.conf.ts ${c.selectedE2e.map((s) => `--spec ${s}`).join(' ')}`)
  } else {
    console.log(dim('  (no e2e specs selected)'))
  }
  if (c.confidence === 'low')
    console.log(dim('  …but confidence is LOW — consider `npm run test:e2e` to be safe.'))
  console.log()
}

function dedupe(xs: string[]): string[] {
  return [...new Set(xs)]
}

/**
 * Above this many selected files, `--run unit` / `--run e2e` is offered instead
 * of a literal command line: a few hundred paths on one line is not a command
 * anyone reads, and pasting it costs more attention than it saves.
 */
const UNIT_COMMAND_INLINE_LIMIT = 20

/** How many files each tier enumerates before the listing is summarised. */
const LIST_PREVIEW_LIMIT = 20

/**
 * The `npm` args that run the recommended unit subset. Three cases collapse to
 * a plain full `npm test`:
 *   • a broad change — the map isn't trustworthy, so don't pretend it is;
 *   • a selection covering more than half the suite — mirrors `computePlan`'s
 *     e2e rule; below that ratio the bundling saved doesn't pay for the risk of
 *     a partial map;
 *   • an *empty* selection — no mapped test means the oracle has no opinion,
 *     and "0 tests, all green" is the one answer it must never give.
 */
export function unitCommandArgs(broad: boolean, unit: string[], totalUnit: number): string[] {
  if (broad || unit.length === 0) return ['test']
  if (unit.length > Math.ceil(totalUnit / 2)) return ['test']
  return ['test', '--', ...unit]
}

function runSelected(
  which: 'e2e' | 'unit' | 'all',
  broad: boolean,
  e2e: string[],
  unit: string[],
  totalE2e: number,
  totalUnit: number,
): void {
  const run = (cmd: string, cmdArgs: string[]): void => {
    console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`)
    execFileSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' })
  }
  if (which === 'unit' || which === 'all') run('npm', unitCommandArgs(broad, unit, totalUnit))
  if (which === 'e2e' || which === 'all') {
    if (broad || e2e.length === totalE2e || e2e.length === 0) run('npm', ['run', 'test:e2e'])
    else run('npx', ['wdio', 'run', 'wdio.conf.ts', ...e2e.flatMap((s) => ['--spec', s])])
  }
}

// Run the CLI only when invoked directly — importing this module (e.g. from
// scripts/check-oracle.mts) must not trigger a git diff + report.
if (isDirectExecution(import.meta.url, 'test-oracle'))
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
