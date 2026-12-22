// `copse-review` — Shell A (docs/plans/copse-reviewer.md, §Packaging), Phase 1,
// and the executable the CI shell's two jobs share (Phase 4).
//
// Stage 0 over the author's own working tree — or, with `--head` and
// `--foreign`, over a contributor's branch — then models × lenses (Stages 1,
// 2 and 5), findings as text, JSON or SARIF, and optionally as one review on
// the pull request. It speaks the headless automation contract rather than a
// private dialect: the model turn is emitted as the canonical `turn_start …
// turn_end` event envelope (`--events`), the run resolves its tool permissions
// from a declared profile that fails closed, and exit codes are the contract's.
import { execFileSync } from 'node:child_process'
import { createWriteStream, type WriteStream } from 'node:fs'
import { access, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  CI_DENY_BY_DEFAULT_PROFILE,
  HEADLESS_EXIT,
  capabilityDecision,
  resolveNonInteractiveDecision,
  serializeHeadlessEvent,
  type HeadlessExitCode,
  type HeadlessPermissionProfile,
} from '@copse/agent/headless-contract.ts'
import { safeJsonParse } from '@copse/std/safe-json.ts'
import { errorMessage } from '@copse/std/errors.ts'
import { memberOf } from '@copse/std/member-of.ts'
import type { LLMProvider } from '@copse/llm/wire-types.ts'
import {
  isReasoningLevel,
  REASONING_LEVELS,
  type ReasoningLevel,
} from '@copse/llm/model-parameters.ts'
import { detectContainerBackend } from './container-backend.ts'
import { buildReviewContext, readFileDiff } from './context.ts'
import {
  isForge,
  postForgeReview,
  FORGES,
  ForgePublicationSkippedError,
  type FetchLike,
  type Forge,
  type ForgeTarget,
} from './forge-review.ts'
import { createEphemeralRunnerBackend, createHostProcessBackend } from './host-process-backend.ts'
import { applyEvidenceFloor, postSummary, renderSummaryBlock, writeSummary } from './pr-summary.ts'
import type { DiffOrigin, IsolationBackend } from './isolation.ts'
import {
  applicableLenses,
  resolveLenses,
  UX_SANITY_LENS,
  VISUAL_LENS,
  type Lens,
} from './lenses.ts'
import { DEFAULT_CONTEXT_BUDGET_CHARS } from './context.ts'
import {
  localModelKey,
  preflightLocalModels,
  requiredContextTokens,
  type LocalModelInfo,
  type LocalPreflight,
} from './local-model-probe.ts'
import { readPullRequestConversation, type PullRequestRef } from './pr-conversation.ts'
import {
  createRemoteImageFetcher,
  type BinaryFetchLike,
  type RemoteImageFetcher,
} from './review-images.ts'
import { serializeCell } from './isolation.ts'
import {
  envValue,
  isProviderKind,
  selectProvider,
  PROVIDER_KINDS,
  type ProviderKind,
  type SelectedProvider,
} from './provider-selection.ts'
import { renderReviewReport } from './report-text.ts'
import { toSarif } from './sarif.ts'
import { decodeMockScript, type MockScript } from './scripted-provider.ts'
import {
  openReviewGround,
  prepareReviewHead,
  prepareVerificationBase,
  runStage0Checks,
  type Stage0Report,
  type TrustedPreparation,
} from './stage0.ts'
import { decodeStage0Report } from './stage0-report.ts'
import { DEFAULT_PREPARE_TIMEOUT_MS } from './project-commands.ts'
import { runReviewers, type Stage2Result } from './stage2.ts'
import { verifyFindings, type Stage4Result, type VerifierRole } from './stage4.ts'
import {
  assembleReviewReport,
  canonicalFindings,
  type ReviewModelRoute,
  type ReviewReport,
} from './stage5.ts'
import type { Finding } from './finding.ts'
import type { ReviewContext } from './context.ts'

export const CLI_VERSION = '0.1.0'

/** The image `--backend container` and a foreign diff's `auto` look for; the app's worker image. */
export const DEFAULT_CONTAINER_IMAGE = 'copse-worker:local'

export const BACKEND_CHOICES = ['auto', 'host', 'container', 'ephemeral-runner'] as const
export type BackendChoice = (typeof BACKEND_CHOICES)[number]
const isBackendChoice = memberOf(BACKEND_CHOICES)

export const USAGE = `usage: copse-review [options]

Review the current repository's working tree against a base ref: build, typecheck,
lint and test on head and base (Stage 0); then models × lenses review it (Stages 1–2),
their candidates are clustered (Stage 3) and verified by reproducer and by an adversarial
challenger (Stage 4), and the survivors are ranked (Stage 5). Findings are the output,
never the exit code.

  --base <ref>            the ref the change is against (default: origin/main, else main)
  --head <ref>            the change under review (default: HEAD plus the working tree);
                          another ref is reviewed as committed
  --foreign               the change is a contributor's, not yours: it executes only in a
                          container (B3) and is otherwise reviewed read-only
  --backend <choice>      ${BACKEND_CHOICES.join(' | ')} (default auto: a container for
                          a foreign diff, else the host process)
  --image <name>          the container image (default ${DEFAULT_CONTAINER_IMAGE}); never pulled
  --allow-unisolated      consent to run your own tree with no isolation backend
  --no-model              Stage 0 only; no model is called
  --preflight             check that the model routes can run this review (a local model is
                          there, loaded with enough context, and can see images if the
                          lenses need it), then exit without reviewing
  --stage0-json <path>    a Stage 0 report another run wrote (or its --json report): read-only
                          unless an explicit container backend supplies focused validation
  --trusted-prepare <path> caller-owned Node script that overrides checkout preparation;
                          mounted read-only in the cell (for trusted CI workflow policy)
  --provider <kind>       ${PROVIDER_KINDS.join(' | ')} (default: inferred from --model)
  --model <id>            model id for the reviewer (repeat, or comma-separate, to fan out)
  --lenses <ids|all>      lenses to run: correctness (default), contracts, boundaries, tests,
                          security, concurrency, transitions, visual (skipped beside others
                          when there is no image to look at)
  --challenger <id>       model that challenges and writes reproducers (default: the first --model)
  --challenger-provider <kind>
                          the challenger's provider (default: --provider, else inferred)
  --challenger-base-url <url>
                          the challenger's endpoint, for a second local server
  --reasoning <level>     reasoning effort for the reviewers: ${REASONING_LEVELS.join(' | ')}
  --challenger-reasoning <level>
                          reasoning effort for the challenger (default: --reasoning)
  --no-verify             skip Stage 4 (no reproducers, no challenge)
  --max-verify <n>        findings to verify, most promising first (default 10)
  --verify-concurrency <n> findings verified at once: 1 or 2 (default 1)
  --concurrency <n>       reviewers running at once (default 2; 1 when every model is local)
  --base-url <url>        endpoint for lmstudio / openai-compatible
  --min-context <tokens>  the context a local model must be loaded with before the review
                          starts (default: what --budget-chars needs; 0 skips the check)
  --mock-script <path>    scripted steps for --provider mock (a list, or {roles:{...}})
  --json <path|->         write the full report as JSON (a path, or - for stdout)
  --sarif <path>          write the surfaced findings as SARIF 2.1.0
  --events <path>         write the model turn's headless events as JSONL (- for stdout)
  --post-review <forge>   post the findings as one review on the pull request:
                          ${FORGES.join(' | ')}; needs --repo and --pr
  --feedback-label <name> add this label after a posted review has findings
  --post-summary <forge>  also keep a risk-and-overview summary at the bottom of the pull
                          request's description, replaced in place on every run
  --summary-only          write the summary and nothing else: no Stage 0, no review, nothing
                          executed; prints the block, and posts it with --post-summary
  --repo <owner/name>     the repository on the forge
  --pr <n>                the pull request number
  --forge-url <url>       the forge's API base (GitHub: GITHUB_API_URL, else api.github.com;
                          Forgejo: the instance URL, else GITHUB_SERVER_URL)
  --read-pr <forge>       read the pull request's description, comments, reviews and images
                          as review context: ${FORGES.join(' | ')}; needs --repo and --pr
  --image-host <host>     also fetch conversation images from this host (repeatable); the
                          forge's own hosts are always allowed; default HTTPS port only
  --budget-chars <n>      diff budget handed to the model (default 60000)
  --max-steps <n>         tool-using steps the reviewer may take
  --store <dir>           pnpm store to mount read-only (default: host standard store)
  --scratch-parent <dir>  parent for disposable checkouts and cell HOME/TMPDIR
                          (default: the operating-system temp directory)
  --time-limit <minutes>  cancel the whole review after this long (exit 130)
  --quiet                 no text report on stdout
  --help

Keys are read from the environment only: ANTHROPIC_API_KEY, OPENAI_API_KEY,
OPENROUTER_API_KEY, LM_STUDIO_URL / LM_STUDIO_MODEL / LM_STUDIO_API_KEY,
COPSE_REVIEW_API_KEY (also the fallback for hosted providers when their own key is unset).
The forge token is COPSE_REVIEW_FORGE_TOKEN, else GITHUB_TOKEN
(Forgejo: also FORGEJO_TOKEN); --read-pr uses COPSE_REVIEW_READ_TOKEN first. Remote providers receive the diff with secrets redacted.

Exit codes follow the headless contract: 0 the reviewer looked (findings or not),
1 the model turn failed or the review could not be posted, 2 bad usage or an
undetectable project, 3 execution was refused for want of consent or isolation,
130 cancelled.`

export interface CliIo {
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd: string
  /**
   * The repository the report names (its SARIF root, the review's thread),
   * when `cwd` is a stand-in for it: `copse-review pr` reviews in a scratch
   * repository holding only the reviewed history, removed when the run ends.
   * Default: the root of the repository under `cwd`.
   */
  readonly repositoryRoot?: string
  readonly minUxSteps?: number
  /** A backend the caller built; `--backend` overrides it. */
  readonly backend?: IsolationBackend
  readonly signal?: AbortSignal
  /** The HTTP client `--post-review` and `--read-pr` use; default the global `fetch`. */
  readonly fetch?: FetchLike
  /** The HTTP client `view_image` fetches conversation images with; default `fetch`. */
  readonly fetchBinary?: BinaryFetchLike
  /** Trusted host adapter: retain a rendered summary for separate publication. */
  readonly deferSummary?: (block: string, headCommit: string | null) => Promise<void>
}

function refExists(ref: string, cwd: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

/**
 * Discover the host's pnpm store from filesystem paths and environment only —
 * never by running `pnpm store path`, which can execute a repository's
 * `.pnpmfile.cjs` before any consent. Shared with the app's review service.
 */
export async function discoverPnpmStore(
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const configured = env['npm_config_store_dir']
  const dataHome =
    process.platform === 'darwin'
      ? join(homedir(), 'Library')
      : process.platform === 'win32'
        ? (env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'))
        : (env['XDG_DATA_HOME'] ?? join(homedir(), '.local', 'share'))
  const candidate = configured ?? join(env['PNPM_HOME'] ?? join(dataHome, 'pnpm'), 'store')
  if (!isAbsolute(candidate)) return undefined
  try {
    await access(candidate)
    return candidate
  } catch {
    return undefined
  }
}

function integer(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  // parseInt alone would read `3x` as 3 and `1.5` as 1.
  const parsed = /^[1-9]\d*$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} must be a positive integer`)
  return parsed
}

/** The models a review calls, resolved before Stage 0. */
interface ModelRoutes {
  readonly reviewers: readonly SelectedProvider[]
  readonly challenger: SelectedProvider
  /** Every route is a server on this machine, sharing its one GPU. */
  readonly allLocal: boolean
}

/** What the pre-flight learned about this route's model on its own server. */
function preflightInfo(
  preflight: LocalPreflight | null,
  selection: SelectedProvider,
): LocalModelInfo | undefined {
  return selection.endpoint === undefined
    ? undefined
    : preflight?.models.get(localModelKey(selection.endpoint, selection.model))
}

function reportRoute(
  role: ReviewModelRoute['role'],
  selection: SelectedProvider,
  preflight: LocalPreflight | null,
): ReviewModelRoute {
  const local = preflightInfo(preflight, selection)
  const reasoning = selection.params?.reasoning
  return {
    role,
    model: selection.model,
    provider: selection.kind,
    ...(selection.endpoint === undefined
      ? {}
      : { endpoint: endpointOrigin(selection.endpoint.baseUrl) }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(local === undefined ? {} : { local }),
  }
}

function modelRoutesForReport(
  routes: ModelRoutes,
  preflight: LocalPreflight | null,
): ReviewModelRoute[] {
  return [
    ...routes.reviewers.map((selection) => reportRoute('reviewer', selection, preflight)),
    reportRoute('challenger', routes.challenger, preflight),
  ]
}

function reasoningLevel(value: string | undefined, name: string): ReasoningLevel | undefined {
  if (value === undefined) return undefined
  if (!isReasoningLevel(value)) {
    throw new Error(`${name} must be one of ${REASONING_LEVELS.join(', ')}`)
  }
  return value
}

/**
 * Where a route's server is, as a report may carry it: the origin alone. A
 * path can hold an account or project identifier (CI's hosted route has one),
 * and a report is an uploaded artifact; userinfo, query and fragment go too.
 */
export function endpointOrigin(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return '(unparseable URL)'
  }
}

/** The reviewer's permission profile: deny everything, allow the cell's shell only when execution was allowed. */
export function reviewPermissionProfile(executionAllowed: boolean): HeadlessPermissionProfile {
  return {
    ...CI_DENY_BY_DEFAULT_PROFILE,
    id: 'copse-review',
    shell: executionAllowed ? 'allow' : 'deny',
  }
}

interface ForgeFlags {
  readonly 'post-review'?: string | undefined
  readonly 'read-pr'?: string | undefined
  readonly 'post-summary'?: string | undefined
  readonly repo?: string | undefined
  readonly pr?: string | undefined
  readonly 'forge-url'?: string | undefined
}

function forgeToken(
  forge: Forge,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return (
    envValue(env, 'COPSE_REVIEW_FORGE_TOKEN') ??
    (forge === 'forgejo' ? envValue(env, 'FORGEJO_TOKEN') : undefined) ??
    envValue(env, 'GITHUB_TOKEN')
  )
}

/** The pull request a forge flag names: owner, repository, number and API base. */
function resolvePullRequest(
  flag: string,
  forge: string,
  flags: ForgeFlags,
  env: Readonly<Record<string, string | undefined>>,
): Omit<PullRequestRef, 'token'> {
  if (!isForge(forge)) throw new Error(`${flag} must be one of ${FORGES.join(', ')}`)
  const repo = flags.repo
  const match = repo === undefined ? null : /^([^/\s]+)\/([^/\s]+)$/.exec(repo)
  if (match === null) throw new Error(`${flag} needs --repo <owner/name>`)
  const number = integer(flags.pr, '--pr')
  if (number === undefined) throw new Error(`${flag} needs --pr <n>`)
  const apiBase =
    flags['forge-url'] ??
    (forge === 'github'
      ? (env['GITHUB_API_URL'] ?? 'https://api.github.com')
      : env['GITHUB_SERVER_URL'])
  if (apiBase === undefined || apiBase.length === 0) {
    throw new Error(`${flag} forgejo needs --forge-url <instance url>`)
  }
  const [, owner = '', name = ''] = match
  return { forge, apiBase, owner, repo: name, number }
}

/**
 * The pull request whose conversation to read, from `--read-pr`. A token is
 * used when there is one; a public repository reads without. A separate
 * read-only COPSE_REVIEW_READ_TOKEN is preferred, so a reviewer that also
 * posts sends its write token only with the post, never with the reads that
 * URLs from the pull request's own text drive.
 */
export function resolvePullRequestRef(
  flags: ForgeFlags,
  env: Readonly<Record<string, string | undefined>>,
): PullRequestRef | null {
  const forge = flags['read-pr']
  if (forge === undefined) return null
  const ref = resolvePullRequest('--read-pr', forge, flags, env)
  const token = envValue(env, 'COPSE_REVIEW_READ_TOKEN') ?? forgeToken(ref.forge, env)
  return token === undefined ? ref : { ...ref, token }
}

/**
 * The review's destination from the flags and the environment, resolved
 * before any model is paid for: a review that could not be posted at the
 * end is the expensive way to learn a token was missing. `--post-review` and
 * `--post-summary` share it, so when both are given they must name one forge.
 */
export function resolveForgeTarget(
  flags: ForgeFlags,
  env: Readonly<Record<string, string | undefined>>,
): Omit<ForgeTarget, 'headCommit'> | null {
  const review = flags['post-review']
  const summary = flags['post-summary']
  if (review !== undefined && summary !== undefined && review !== summary) {
    throw new Error('--post-review and --post-summary must name the same forge')
  }
  const forge = review ?? summary
  if (forge === undefined) return null
  const flag = review === undefined ? '--post-summary' : '--post-review'
  const ref = resolvePullRequest(flag, forge, flags, env)
  const token = forgeToken(ref.forge, env)
  if (token === undefined) {
    throw new Error(`${flag} needs a token in COPSE_REVIEW_FORGE_TOKEN or GITHUB_TOKEN`)
  }
  return { ...ref, token }
}

async function loadMockScript(path: string | undefined): Promise<MockScript | undefined> {
  if (path === undefined) return undefined
  const script = safeJsonParse(await readFile(path, 'utf8'), decodeMockScript)
  if (script === null) throw new Error(`${path} is not a valid mock script`)
  return script
}

/** `--model` entries, repeated or comma-separated, trimmed and non-empty. */
function modelIds(entries: readonly string[] | undefined): string[] {
  return (entries ?? [])
    .flatMap((entry) => entry.split(','))
    .map((id) => id.trim())
    .filter((id) => id.length > 0)
}

interface SummaryRun {
  readonly io: CliIo
  readonly selection: SelectedProvider
  readonly context: ReviewContext
  /** The review this summary accompanies; null for `--summary-only`. */
  readonly report: ReviewReport | null
  readonly target: Omit<ForgeTarget, 'headCommit'> | null
  readonly print: boolean
}

/**
 * Write the summary, print it, and keep it in the pull request's description
 * when there is a target. Returns why it could not, or null.
 */
async function summarise(run: SummaryRun): Promise<string | null> {
  const { io, context } = run
  const { summary, turn } = await writeSummary({
    provider: run.selection.providerFor('summary'),
    model: run.selection.model,
    context,
    threadId: `copse-review:summary:${context.headCommit}`,
    turnId: `summary-${context.headCommit.slice(0, 10)}`,
    signal: io.signal,
  })
  if (summary === null) return `the summary did not complete: ${turn.error ?? turn.stopReason}`
  const headCommit = context.dirtyWorkingTree ? null : context.headCommit
  const block = renderSummaryBlock(applyEvidenceFloor(summary, run.report), {
    headCommit,
    toolVersion: CLI_VERSION,
    report: run.report,
  })
  if (run.print) io.stdout(`${block}\n`)
  if (run.target === null) return null
  if (io.deferSummary !== undefined) {
    await io.deferSummary(block, headCommit)
    io.stderr('copse-review: saved the summary for separate publication\n')
    return null
  }
  const posted = await postSummary({ ...run.target, headCommit }, block, {
    ...(io.fetch ? { fetch: io.fetch } : {}),
  })
  const where = `${run.target.owner}/${run.target.repo}#${String(run.target.number)}`
  io.stderr(
    posted.updated
      ? `copse-review: updated the summary in the description of ${where}\n`
      : `copse-review: left the description of ${where} as it was: ${posted.reason}\n`,
  )
  return null
}

/**
 * `--summary-only`: read-only checkouts and one model turn. Nothing from the
 * change is executed, whatever its origin, so this is safe to run on every
 * push with the model key present.
 */
async function summaryOnly(options: {
  readonly io: CliIo
  readonly baseRef: string
  readonly headRef: string | undefined
  readonly diffOrigin: DiffOrigin
  readonly selection: SelectedProvider
  readonly budgetChars: number | undefined
  readonly scratchParent: string | undefined
  readonly target: Omit<ForgeTarget, 'headCommit'> | null
  readonly quiet: boolean
}): Promise<HeadlessExitCode> {
  const { io } = options
  const ground = await openReviewGround({
    repoRoot: io.cwd,
    baseRef: options.baseRef,
    ...(options.headRef === undefined ? {} : { headRef: options.headRef }),
    backend: createHostProcessBackend(),
    diffOrigin: options.diffOrigin,
    unisolatedConsent: false,
    readOnlyCheckouts: true,
    hostEnv: io.env,
    ...(options.scratchParent === undefined ? {} : { scratchParent: options.scratchParent }),
  })
  try {
    if (ground.checkouts === null) {
      io.stderr('copse-review: no checkouts were materialised for the summary\n')
      return HEADLESS_EXIT.FAILURE
    }
    const context = await buildReviewContext({
      checkouts: ground.checkouts,
      ...(options.budgetChars === undefined ? {} : { budgetChars: options.budgetChars }),
    })
    const error = await summarise({
      io,
      selection: options.selection,
      context,
      report: null,
      target: options.target,
      print: !options.quiet,
    })
    if (io.signal?.aborted) return HEADLESS_EXIT.CANCELLED
    if (error !== null) {
      io.stderr(`copse-review: ${error}\n`)
      return HEADLESS_EXIT.FAILURE
    }
    return HEADLESS_EXIT.SUCCESS
  } catch (err) {
    if (io.signal?.aborted) return HEADLESS_EXIT.CANCELLED
    io.stderr(`copse-review: the summary could not be written: ${errorMessage(err)}\n`)
    return HEADLESS_EXIT.FAILURE
  } finally {
    await ground.close()
  }
}

async function importStage0(path: string): Promise<Stage0Report> {
  const report = safeJsonParse(await readFile(path, 'utf8'), decodeStage0Report)
  if (report === null) throw new Error(`${path} is not a Stage 0 report`)
  return report
}

export async function main(argv: readonly string[], callerIo: CliIo): Promise<HeadlessExitCode> {
  // Rebound once below when --time-limit adds a deadline to the caller's signal.
  let io = callerIo
  if (io.signal?.aborted) return HEADLESS_EXIT.CANCELLED
  let parsed
  try {
    parsed = parseArgs({
      args: argv[0] === '--' ? argv.slice(1) : [...argv],
      options: {
        base: { type: 'string' },
        head: { type: 'string' },
        foreign: { type: 'boolean', default: false },
        backend: { type: 'string' },
        image: { type: 'string' },
        'allow-unisolated': { type: 'boolean', default: false },
        'no-model': { type: 'boolean', default: false },
        preflight: { type: 'boolean', default: false },
        'stage0-json': { type: 'string' },
        'trusted-prepare': { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string', multiple: true },
        lenses: { type: 'string' },
        challenger: { type: 'string' },
        'challenger-provider': { type: 'string' },
        'challenger-base-url': { type: 'string' },
        reasoning: { type: 'string' },
        'challenger-reasoning': { type: 'string' },
        'min-context': { type: 'string' },
        'time-limit': { type: 'string' },
        'no-verify': { type: 'boolean', default: false },
        'max-verify': { type: 'string' },
        'verify-concurrency': { type: 'string' },
        concurrency: { type: 'string' },
        'base-url': { type: 'string' },
        'mock-script': { type: 'string' },
        json: { type: 'string' },
        sarif: { type: 'string' },
        events: { type: 'string' },
        'post-review': { type: 'string' },
        'feedback-label': { type: 'string' },
        'read-pr': { type: 'string' },
        'image-host': { type: 'string', multiple: true },
        'post-summary': { type: 'string' },
        'summary-only': { type: 'boolean', default: false },
        repo: { type: 'string' },
        pr: { type: 'string' },
        'forge-url': { type: 'string' },
        'budget-chars': { type: 'string' },
        'max-steps': { type: 'string' },
        store: { type: 'string' },
        'scratch-parent': { type: 'string' },
        quiet: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
      allowPositionals: false,
    })
  } catch (err) {
    io.stderr(`copse-review: ${errorMessage(err)}\n${USAGE}\n`)
    return HEADLESS_EXIT.USAGE
  }
  const { values } = parsed
  if (values.help) {
    io.stdout(`${USAGE}\n`)
    return HEADLESS_EXIT.SUCCESS
  }

  let providerKind: ProviderKind | undefined
  if (values.provider !== undefined) {
    if (!isProviderKind(values.provider)) {
      io.stderr(
        `copse-review: unknown provider ${values.provider}; one of ${PROVIDER_KINDS.join(', ')}\n`,
      )
      return HEADLESS_EXIT.USAGE
    }
    providerKind = values.provider
  }
  let challengerKind: ProviderKind | undefined
  if (values['challenger-provider'] !== undefined) {
    if (!isProviderKind(values['challenger-provider'])) {
      io.stderr(
        `copse-review: unknown challenger provider ${values['challenger-provider']}; one of ${PROVIDER_KINDS.join(', ')}\n`,
      )
      return HEADLESS_EXIT.USAGE
    }
    challengerKind = values['challenger-provider']
  }
  if (values.backend !== undefined && !isBackendChoice(values.backend)) {
    io.stderr(
      `copse-review: unknown backend ${values.backend}; one of ${BACKEND_CHOICES.join(', ')}\n`,
    )
    return HEADLESS_EXIT.USAGE
  }
  let budgetChars: number | undefined
  let maxSteps: number | undefined
  let maxVerify: number | undefined
  let verifyConcurrency: number | undefined
  let concurrency: number | undefined
  let minContext: number | undefined
  let timeLimitMinutes: number | undefined
  let reviewerReasoning: ReasoningLevel | undefined
  let challengerReasoning: ReasoningLevel | undefined
  let scratchParent: string | undefined
  let lenses
  let forgeTarget: Omit<ForgeTarget, 'headCommit'> | null
  let feedbackLabel: string | undefined
  let pullRequest: PullRequestRef | null
  let importedStage0: Stage0Report | null = null
  let trustedPreparation: TrustedPreparation | undefined
  try {
    budgetChars = integer(values['budget-chars'], '--budget-chars')
    maxSteps = integer(values['max-steps'], '--max-steps')
    maxVerify = integer(values['max-verify'], '--max-verify')
    const requestedVerificationConcurrency = values['verify-concurrency']
    if (
      requestedVerificationConcurrency !== undefined &&
      requestedVerificationConcurrency !== '1' &&
      requestedVerificationConcurrency !== '2'
    )
      throw new Error('--verify-concurrency must be 1 or 2')
    verifyConcurrency = integer(requestedVerificationConcurrency, '--verify-concurrency')
    concurrency = integer(values.concurrency, '--concurrency')
    minContext = values['min-context'] === '0' ? 0 : integer(values['min-context'], '--min-context')
    timeLimitMinutes = integer(values['time-limit'], '--time-limit')
    reviewerReasoning = reasoningLevel(values.reasoning, '--reasoning')
    challengerReasoning =
      reasoningLevel(values['challenger-reasoning'], '--challenger-reasoning') ?? reviewerReasoning
    if (values['scratch-parent'] !== undefined) {
      scratchParent = await realpath(values['scratch-parent'])
      if (!(await stat(scratchParent)).isDirectory()) {
        throw new Error('--scratch-parent must name a directory')
      }
    }
    lenses = resolveLenses(values.lenses)
    if (values['summary-only']) {
      const conflict = (['post-review', 'stage0-json', 'no-model'] as const).find(
        (flag) => values[flag] !== undefined && values[flag] !== false,
      )
      if (conflict !== undefined)
        throw new Error(`--summary-only cannot be used with --${conflict}`)
    }
    forgeTarget = resolveForgeTarget(values, io.env)
    if (values['feedback-label'] !== undefined) {
      feedbackLabel = values['feedback-label'].trim()
      if (feedbackLabel.length === 0) throw new Error('--feedback-label must not be empty')
    }
    pullRequest = resolvePullRequestRef(values, io.env)
    if (values['stage0-json'] !== undefined)
      importedStage0 = await importStage0(values['stage0-json'])
    if (values['trusted-prepare'] !== undefined) {
      const script = await realpath(values['trusted-prepare'])
      if (!(await stat(script)).isFile()) throw new Error('--trusted-prepare must name a file')
      trustedPreparation = {
        argv: ['node', script],
        timeoutMs: DEFAULT_PREPARE_TIMEOUT_MS,
        readOnlyPaths: [script],
      }
    }
  } catch (err) {
    io.stderr(`copse-review: ${errorMessage(err)}\n`)
    return HEADLESS_EXIT.USAGE
  }

  if (values.preflight && values['summary-only']) {
    io.stderr('copse-review: --preflight cannot be used with --summary-only\n')
    return HEADLESS_EXIT.USAGE
  }
  // A pre-flight ends in seconds; a deadline armed for it would outlive it and
  // later announce that a review it never ran was being cancelled.
  if (timeLimitMinutes !== undefined && !values.preflight) {
    const deadline = AbortSignal.timeout(timeLimitMinutes * 60_000)
    deadline.addEventListener(
      'abort',
      () => {
        callerIo.stderr(
          `copse-review: the ${String(timeLimitMinutes)}-minute time limit was reached; cancelling the review\n`,
        )
      },
      { once: true },
    )
    io = {
      ...io,
      signal: io.signal === undefined ? deadline : AbortSignal.any([io.signal, deadline]),
    }
  }

  const startedAt = Date.now()
  const baseRef = values.base ?? (refExists('origin/main', io.cwd) ? 'origin/main' : 'main')
  const diffOrigin: DiffOrigin = values.foreign ? 'foreign' : 'own'
  const image = values.image ?? DEFAULT_CONTAINER_IMAGE

  if (values['summary-only']) {
    let selection: SelectedProvider
    try {
      selection = selectProvider(
        {
          kind: providerKind,
          model: modelIds(values.model)[0],
          baseUrl: values['base-url'],
          script: await loadMockScript(values['mock-script']),
          params: reviewerReasoning === undefined ? undefined : { reasoning: reviewerReasoning },
        },
        io.env,
      )
    } catch (err) {
      io.stderr(`copse-review: ${errorMessage(err)}\n`)
      return HEADLESS_EXIT.USAGE
    }
    return await summaryOnly({
      io,
      baseRef,
      headRef: values.head,
      diffOrigin,
      selection,
      budgetChars,
      scratchParent,
      target: forgeTarget,
      quiet: values.quiet,
    })
  }

  // The model routes, resolved before anything runs, so a local model that
  // cannot hold the review fails here in seconds rather than after Stage 0's
  // builds and tests. A route that cannot be built at all (a missing key) is
  // reported after Stage 0 as before: the checks still stand on their own.
  let routes: ModelRoutes | null = null
  let routeError: string | null = null
  let preflight: LocalPreflight | null = null
  if (!values['no-model']) {
    try {
      const script = await loadMockScript(values['mock-script'])
      const ids = modelIds(values.model)
      const reviewerParams =
        reviewerReasoning === undefined ? undefined : { reasoning: reviewerReasoning }
      const selections = (ids.length === 0 ? [undefined] : ids).map((model) =>
        selectProvider(
          {
            kind: providerKind,
            model,
            baseUrl: values['base-url'],
            script,
            params: reviewerParams,
          },
          io.env,
        ),
      )
      const first = selections[0]
      if (first === undefined) throw new Error('no model selected')
      const separateChallenger =
        values.challenger !== undefined ||
        challengerKind !== undefined ||
        values['challenger-base-url'] !== undefined ||
        challengerReasoning !== reviewerReasoning
      const challenger = separateChallenger
        ? selectProvider(
            {
              kind: challengerKind ?? providerKind,
              model: values.challenger ?? first.model,
              baseUrl: values['challenger-base-url'] ?? values['base-url'],
              script,
              params:
                challengerReasoning === undefined ? undefined : { reasoning: challengerReasoning },
            },
            io.env,
          )
        : first
      routes = {
        reviewers: selections,
        challenger,
        allLocal: [...selections, challenger].every(
          (selection) => selection.endpoint !== undefined && !selection.remote,
        ),
      }
    } catch (err) {
      routeError = errorMessage(err)
    }
  }
  if (routes !== null) {
    // Only the machine's own servers, or an LM Studio elsewhere: a hosted
    // OpenAI-compatible API (CI's configured route) has no catalogue to read.
    const local = [...routes.reviewers, routes.challenger].flatMap((selection) =>
      selection.endpoint === undefined || (selection.remote && selection.kind !== 'lmstudio')
        ? []
        : [{ model: selection.model, endpoint: selection.endpoint }],
    )

    if (local.length > 0) {
      preflight = await preflightLocalModels(local, {
        minContextTokens:
          minContext ?? requiredContextTokens(budgetChars ?? DEFAULT_CONTEXT_BUDGET_CHARS),
      })
      for (const note of preflight.notes) io.stderr(`copse-review: ${note}\n`)
      if (preflight.problems.length > 0) {
        for (const problem of preflight.problems) io.stderr(`copse-review: ${problem}\n`)
        return HEADLESS_EXIT.USAGE
      }
      // Only the visual lens asked for, and no reviewer can see: nothing would
      // run, and Stage 0 has not started yet, so say so now.
      if (
        lenses.length > 0 &&
        lenses.every((lens) => lens === VISUAL_LENS) &&
        routes.reviewers.every((selection) => preflightInfo(preflight, selection)?.vision === false)
      ) {
        io.stderr('copse-review: the visual lens needs a reviewer model that can see images\n')
        return HEADLESS_EXIT.USAGE
      }
    }
  }
  if (values.preflight) {
    io.stderr(
      routeError === null
        ? 'copse-review: the model routes can run this review\n'
        : `copse-review: ${routeError}\n`,
    )
    return routeError === null ? HEADLESS_EXIT.SUCCESS : HEADLESS_EXIT.USAGE
  }

  // The backend. Imported Stage 0 stays read-only unless the caller explicitly
  // supplies a real container. It may never reuse the secret-bearing runner as
  // an asserted ephemeral cell. Otherwise the flag decides, then the caller's
  // backend, then `auto`: a container for a contributor's diff (the only
  // strength that may run it, B3), the host process for one's own.
  let backend: IsolationBackend
  let backendNote: string | null = null
  if (importedStage0 !== null) {
    if (values.backend === 'ephemeral-runner') {
      io.stderr(
        'copse-review: --stage0-json cannot use --backend ephemeral-runner; the model job holds secrets, so focused validation needs --backend container\n',
      )
      return HEADLESS_EXIT.USAGE
    }
    if (values.backend === 'container') {
      const detection = await detectContainerBackend({ image })
      if (detection.backend === null) {
        io.stderr(`copse-review: no container backend for ${image}: ${detection.reason}\n`)
        return HEADLESS_EXIT.APPROVAL_REQUIRED
      }
      backend = detection.backend
    } else if (values.backend === undefined && io.backend?.strength === 'container') {
      backend = io.backend
    } else {
      backend = createHostProcessBackend()
    }
  } else if (values.backend === undefined && io.backend !== undefined) {
    backend = io.backend
  } else {
    const choice: BackendChoice = values.backend ?? 'auto'
    if (choice === 'host') backend = createHostProcessBackend()
    else if (choice === 'ephemeral-runner') backend = createEphemeralRunnerBackend()
    else if (choice === 'container' || diffOrigin === 'foreign') {
      const detection = await detectContainerBackend({ image })
      if (detection.backend !== null) backend = detection.backend
      else if (choice === 'container') {
        io.stderr(`copse-review: no container backend for ${image}: ${detection.reason}\n`)
        return HEADLESS_EXIT.APPROVAL_REQUIRED
      } else {
        backend = createHostProcessBackend()
        backendNote = `no container backend for ${image} (${detection.reason}); a foreign diff is reviewed read-only`
      }
    } else backend = createHostProcessBackend()
  }

  const ground = await openReviewGround({
    repoRoot: io.cwd,
    baseRef,
    ...(values.head !== undefined ? { headRef: values.head } : {}),
    backend,
    diffOrigin,
    unisolatedConsent: importedStage0 === null && values['allow-unisolated'],
    // A refused execution still gets the model stages over the checkouts when
    // the ground was executed elsewhere, or when the diff is a contributor's:
    // "degrade to read-only lenses plus the challenger pass, and say so".
    readOnlyCheckouts: importedStage0 !== null || diffOrigin === 'foreign',
    hostEnv: io.env,
    dependencyStore: values.store ?? (await discoverPnpmStore(io.env)),
    ...(scratchParent === undefined ? {} : { scratchParent }),
    ...(trustedPreparation === undefined ? {} : { trustedPreparation }),
  })
  try {
    if (backendNote !== null) io.stderr(`copse-review: ${backendNote}\n`)
    let stage0: Stage0Report
    if (importedStage0 === null) {
      stage0 = await runStage0Checks(ground, io.signal)
    } else {
      const localHead = ground.checkouts?.headCommit ?? null
      if (localHead !== null && importedStage0.headCommit !== localHead) {
        io.stderr(
          `copse-review: ${values['stage0-json'] ?? ''} is a Stage 0 report for ${importedStage0.headCommit ?? '?'}, but the head under review is ${localHead}\n`,
        )
        return HEADLESS_EXIT.USAGE
      }
      stage0 = importedStage0
    }
    if (io.repositoryRoot !== undefined) stage0 = { ...stage0, repositoryRoot: io.repositoryRoot }
    const executed = stage0.execution.decision.execute
    const profile = reviewPermissionProfile(ground.decision.execute && ground.cell !== null)
    const shellDecision = resolveNonInteractiveDecision(capabilityDecision(profile, 'shell'), {
      interactive: false,
    })

    let reviews: Stage2Result[] = []
    let verification: Stage4Result | null = null
    let findings: Finding[] = stage0.findings.slice()
    let context: ReviewContext | null = null
    let summarySelection: SelectedProvider | undefined
    let modelError: string | null = null
    let eventsFile: WriteStream | null = null
    if (!values['no-model'] && ground.checkouts !== null) {
      try {
        if (importedStage0 !== null && ground.cell !== null) {
          await prepareReviewHead(ground, io.signal)
        }
        if (routes === null) throw new Error(routeError ?? 'no model selected')
        const selections = routes.reviewers
        const first = selections[0]
        if (first === undefined) throw new Error('no model selected')
        summarySelection = first
        const challengerSelection = routes.challenger
        context = await buildReviewContext({
          checkouts: ground.checkouts,
          prioritizeUx: lenses.includes(UX_SANITY_LENS),
          ...(budgetChars !== undefined ? { budgetChars } : {}),
        })
        let fetchRemoteImage: RemoteImageFetcher | undefined
        if (pullRequest !== null) {
          // The conversation is context, not a precondition: a forge hiccup
          // leaves the review running on the diff alone, and says so.
          try {
            context = {
              ...context,
              conversation: await readPullRequestConversation(pullRequest, {
                ...(io.fetch === undefined ? {} : { fetch: io.fetch }),
              }),
            }
            fetchRemoteImage = createRemoteImageFetcher(pullRequest, {
              extraHosts: values['image-host'] ?? [],
              ...(io.fetchBinary === undefined ? {} : { fetch: io.fetchBinary }),
            })
          } catch (err) {
            io.stderr(
              `copse-review: could not read the pull request conversation: ${errorMessage(err)}\n`,
            )
          }
        }
        const { lenses: reviewLenses, skipped } = applicableLenses(lenses, context)
        if (skipped.length > 0) {
          io.stderr('copse-review: no image to look at; the visual lens did not run\n')
        }
        // Each event reaches the file as it happens: an agent following a
        // review from disk sees it progress, and a crash keeps what ran.
        if (values.events !== undefined && values.events !== '-') {
          const stream = createWriteStream(values.events, { encoding: 'utf8' })
          stream.on('error', (err) => {
            io.stderr(`copse-review: could not write --events: ${errorMessage(err)}\n`)
          })
          eventsFile = stream
        }
        const onEvent = (event: Parameters<typeof serializeHeadlessEvent>[0]): void => {
          const line = serializeHeadlessEvent(event)
          if (values.events === '-') io.stdout(`${line}\n`)
          else eventsFile?.write(`${line}\n`)
        }
        const cell = ground.cell === null ? null : serializeCell(ground.cell)
        const threadId = `copse-review:${stage0.repositoryRoot}`
        const turnPrefix = `review-${stage0.headCommit?.slice(0, 10) ?? 'head'}`
        const host = {
          context,
          headCheckout: ground.checkouts.head,
          cell,
          shellDecision,
          scrub: (text: string): string => ground.scrub(text),
          fetchRemoteImage,
        }
        // The context a local model is loaded with, so its turns trim their own
        // history to fit instead of the server cutting the request unnoticed.
        const loadedContext = (selection: SelectedProvider): number | undefined => {
          const info = preflightInfo(preflight, selection)
          return info?.loaded === true && info.loadedContextLength !== null
            ? info.loadedContextLength
            : undefined
        }
        // A model its server says is text-only neither runs the visual lens
        // nor is offered view_image, whose result would put an image in front
        // of it. Unknown (a server with no catalogue) counts as able to see.
        const reviewers = selections.flatMap((selection) => {
          const canSeeImages = preflightInfo(preflight, selection)?.vision !== false
          const spec = {
            model: selection.model,
            providerFor: (lens: Lens): LLMProvider => selection.providerFor(`review:${lens.id}`),
            canSeeImages,
            contextTokens: loadedContext(selection),
          }
          if (canSeeImages || !reviewLenses.includes(VISUAL_LENS)) return [spec]
          io.stderr(
            `copse-review: ${selection.model} cannot see images, so it does not run the visual lens\n`,
          )
          const lenses = reviewLenses.filter((lens) => lens !== VISUAL_LENS)
          return lenses.length === 0 ? [] : [{ ...spec, lenses }]
        })
        if (reviewers.length === 0) {
          throw new Error('the visual lens needs a reviewer model that can see images')
        }
        reviews = await runReviewers({
          ...host,
          validation: stage0,
          reviewers,
          lenses: reviewLenses,
          threadId,
          turnPrefix,
          // One GPU serves every local model: parallel turns only take turns on
          // it and evict each other's prompt cache.
          concurrency: concurrency ?? (routes.allLocal ? 1 : undefined),
          signal: io.signal,
          onEvent,
          maxSteps,
          minUxSteps: io.minUxSteps,
        })
        findings = canonicalFindings(stage0, reviews)
        if (!values['no-verify']) {
          const role = (name: string): VerifierRole => ({
            model: challengerSelection.model,
            provider: challengerSelection.providerFor(name),
            contextTokens: loadedContext(challengerSelection),
          })
          let baseReady: Promise<void> | undefined
          verification = await verifyFindings({
            ...host,
            baseCheckout: ground.checkouts.base,
            prepareBase: (signal) =>
              (baseReady ??= prepareVerificationBase(ground, stage0, signal, {
                reuseStage0Artifacts: importedStage0 === null,
              })),
            findings,
            reproducer: role('reproduce'),
            challenger: role('challenge'),
            threadId,
            turnPrefix,
            maxVerified: maxVerify,
            concurrency: verifyConcurrency,
            signal: io.signal,
            onEvent,
          })
          findings = [...verification.findings]
        }
      } catch (err) {
        modelError = errorMessage(err)
      } finally {
        const stream = eventsFile
        if (stream !== null) await new Promise<void>((done) => stream.end(done))
      }
    } else if (!values['no-model']) {
      modelError = ground.decision.execute
        ? 'no checkouts were materialised'
        : `not executed: ${ground.decision.reason}`
    }

    const report = assembleReviewReport({
      stage0,
      context,
      reviews,
      verification,
      findings,
      startedAt,
      models: routes === null ? undefined : modelRoutesForReport(routes, preflight),
    })
    if (values.json !== undefined) {
      const json = JSON.stringify(report, null, 2)
      if (values.json === '-') io.stdout(`${json}\n`)
      else await writeFile(values.json, `${json}\n`, 'utf8')
    }
    if (values.sarif !== undefined) {
      const sarif = toSarif(report.findings, {
        toolVersion: CLI_VERSION,
        repositoryRoot: stage0.repositoryRoot,
        headCommit: stage0.headCommit,
      })
      await writeFile(values.sarif, `${JSON.stringify(sarif, null, 2)}\n`, 'utf8')
    }
    if (!values.quiet && values.json !== '-' && values.events !== '-') {
      io.stdout(`${renderReviewReport(report)}\n`)
    }
    if (modelError !== null) io.stderr(`copse-review: model review did not run: ${modelError}\n`)

    let postError: string | null = null
    if (values['post-review'] !== undefined && forgeTarget !== null && !io.signal?.aborted) {
      try {
        const { checkouts } = ground
        const { mergeBase, headCommit, dirtyWorkingTree } = stage0
        const posted = await postForgeReview(
          { ...forgeTarget, headCommit: stage0.headCommit },
          report,
          {
            toolVersion: CLI_VERSION,
            ...(io.fetch ? { fetch: io.fetch } : {}),
            // Use the committed diff, independent of prompt truncation and any
            // files touched by verification. Working-tree findings stay in the body.
            diffForPath: async (path) =>
              checkouts !== null && mergeBase !== null && headCommit !== null && !dirtyWorkingTree
                ? readFileDiff(
                    { gitDir: checkouts.headGitDir, workTree: checkouts.head },
                    mergeBase,
                    path,
                    { headCommit },
                  )
                : '',
            // A pull request gets a review only when there is something to raise,
            // and not a finding its stacked sibling already carries.
            skipWhenEmpty: true,
            skipRaisedElsewhere: true,
            ...(feedbackLabel === undefined ? {} : { feedbackLabel }),
          },
        )
        const where = `${forgeTarget.owner}/${forgeTarget.repo}#${String(forgeTarget.number)}`
        if (posted.feedbackLabelError !== undefined) {
          postError = posted.feedbackLabelError
          io.stderr(
            `copse-review: the feedback label could not be added to ${where}: ${posted.feedbackLabelError}\n`,
          )
        }
        const repeated = posted.repeatedElsewhere
          ? `; ${String(posted.repeatedElsewhere)} finding(s) already raised on another open pull request`
          : ''
        const superseded = posted.superseded
          ? `; ${String(posted.superseded)} earlier review(s) ${posted.notPosted ? 'marked resolved' : 'superseded'}`
          : ''
        io.stderr(
          posted.notPosted
            ? `copse-review: nothing to raise on ${where}, so no review was posted${repeated}${superseded}\n`
            : `copse-review: posted the review on ${where} (${String(posted.inline)} inline comment(s)${posted.folded > 0 ? `, ${String(posted.folded)} folded into the body` : ''}${repeated}${superseded})\n`,
        )
        if (posted.repeatLookupError !== undefined) {
          io.stderr(
            `copse-review: could not check other open pull requests, so every finding was kept: ${posted.repeatLookupError}\n`,
          )
        }
        if (posted.supersedeError !== undefined) {
          io.stderr(
            `copse-review: earlier reviews were left as they were: ${posted.supersedeError}\n`,
          )
        }
      } catch (err) {
        if (err instanceof ForgePublicationSkippedError) {
          io.stderr(`copse-review: publication skipped: ${err.message}\n`)
        } else {
          postError = errorMessage(err)
          io.stderr(`copse-review: the review could not be posted: ${postError}\n`)
        }
      }
    }

    // After the review, so a summary that fails never costs the findings.
    let summaryError: string | null = null
    if (values['post-summary'] !== undefined && forgeTarget !== null && !io.signal?.aborted) {
      try {
        summaryError =
          summarySelection === undefined || context === null
            ? 'no model read the change'
            : await summarise({
                io,
                selection: summarySelection,
                context,
                report,
                target: forgeTarget,
                print: false,
              })
      } catch (err) {
        summaryError = errorMessage(err)
      }
      if (summaryError !== null) {
        io.stderr(`copse-review: the pull request summary was not updated: ${summaryError}\n`)
      }
    }

    if (!executed) return HEADLESS_EXIT.APPROVAL_REQUIRED
    if (stage0.coverage.notChecked.some((note) => note.kind === 'all')) return HEADLESS_EXIT.USAGE
    if (io.signal?.aborted) return HEADLESS_EXIT.CANCELLED
    if (
      modelError !== null ||
      postError !== null ||
      summaryError !== null ||
      reviews.some((review) => review.outcome === 'failed')
    ) {
      return HEADLESS_EXIT.FAILURE
    }
    return HEADLESS_EXIT.SUCCESS
  } catch (err) {
    if (io.signal?.aborted) return HEADLESS_EXIT.CANCELLED
    throw err
  } finally {
    await ground.close()
  }
}
