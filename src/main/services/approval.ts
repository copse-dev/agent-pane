import { webApprovalDetails } from '@shared/approval-copy.ts'
import { parseFetchUrl, webOriginKey } from './security/web-origin-policy.ts'
import type { ProtectedChoice } from '../windows/protected-confirmation-overlay.ts'
import type { BrowserWindow, IpcMain, WebContents } from 'electron'
import { AsyncLocalStorage } from 'node:async_hooks'
import { AcpTurnEnded } from './acp/turn-end.ts'
import {
  abortAllAcpPermissions,
  cancelApprovalsForAcpToolCall,
  trackAcpPermissionToolCall,
} from './acp/acp-permission-registry.ts'

// Re-exported so existing importers keep using `approval.ts` as the entry point.
export { cancelApprovalsForAcpToolCall, trackAcpPermissionToolCall }
import { randomUUID } from 'node:crypto'
import {
  approvalOpenProtectedSchema,
  approvalRespondSchema,
  assertMainFrameSender,
  IpcValidationError,
  parseIpcArgs,
} from '../ipc/ipc-guards.ts'
import { getActiveRunThread, getActiveRunTurnTreeId } from './thread-models.ts'
import {
  getApprovalOperationKey,
  getApprovalBridgeOwnerId,
  getApprovalToolCallId,
  getBridgeExecutionId,
} from './approval-tool-call-context.ts'
import { withRunDeadlinePaused } from './hooks/run-deadline.ts'
import { recordDecision } from './security/decision-log-store.ts'
import { SHELL_DECISION_SUBJECT } from '@shared/threads/decision-log.ts'
import type { PromptCause } from '@shared/threads/prompt-cause.ts'
import {
  DeferredApprovalError,
  deferredApprovalMessage,
} from '@shared/threads/deferred-approval.ts'
import { isDeferralModeActive } from './security/deferral-mode.ts'
import { deferApproval } from './security/deferred-approval-store.ts'
import type { UserAlertSender } from './user-alerts.ts'
import { resolveRendererPromptTarget, type RendererPromptTarget } from './renderer-prompt-target.ts'
import { getAgentExecutionRoot } from './execution-root.ts'
import {
  humanDecisions,
  humanDecisionActor,
  humanDecisionSource,
  type HumanDecisionPrincipal,
} from './human-decisions.ts'
import { getThreadExecutionContext } from './thread-execution-context.ts'
import { isRecord } from '@shared/unknown-value.ts'
import { beginCommandApprovalWait } from './exec/command-phase.ts'

/**
 * Abort reason a transport passes when the CALLER went away but the user's
 * answer is still wanted.
 *
 * The ACP native bridge aborts a tool call with this when the external agent
 * abandons the MCP request — Codex's client gives up on a silent call after
 * roughly 300 s, and any approval the user takes more than five minutes to
 * click used to be cancelled underneath them, with the agent seeing a bare
 * failure. An abort carrying this reason is a *detach*, not a cancel: the
 * prompt stays open, the caller is told to retry (see
 * {@link ApprovalPendingError}), and the eventual verdict is kept for a bounded
 * time so the retry reuses it without prompting again.
 *
 * `AbortSignal.any` propagates the first source's reason to the merged signal,
 * so the bridge can keep merging its per-call abort with the turn and session
 * aborts and this module still tells the three apart.
 */
export class AbandonedCallAbort extends Error {
  override readonly name = 'AbandonedCallAbort'

  constructor(detail = 'the tool call was abandoned by its client') {
    super(detail)
  }
}

export function isAbandonedCallAbort(reason: unknown): boolean {
  if (reason instanceof AbandonedCallAbort) return true
  return isRecord(reason) && reason['name'] === 'AbandonedCallAbort'
}

/**
 * Thrown to the caller whose call was abandoned while its prompt stays open.
 * A throw rather than a denial for the same reason {@link DeferredApprovalError}
 * is one: every gate caller reads `approved === false` as "the user declined"
 * and carries on quietly, and this must reach the agent as a clear instruction.
 */
export class ApprovalPendingError extends Error {
  override readonly name = 'ApprovalPendingError'

  readonly retry:
    | {
        settled: Promise<ApprovalResponse>
        available: () => boolean
      }
    | undefined

  constructor(title: string, retry?: ApprovalPendingError['retry']) {
    super(approvalPendingMessage(title))
    this.retry = retry
  }
}

export function approvalPendingMessage(title: string): string {
  return (
    `Approval is still pending in Copse ("${title}"): this tool call was abandoned ` +
    `before the user answered, but the prompt stays open. Do not treat this as a denial. ` +
    `Retry the exact same call (same command, working directory and arguments); once the ` +
    `user answers, the retry reuses that answer without prompting again, for up to ` +
    `${String(ABANDONED_VERDICT_TTL_MS / 60_000)} minutes.`
  )
}

/** How long an abandoned call's verdict is kept for an identical retry. */
export const ABANDONED_VERDICT_TTL_MS = 10 * 60_000

export interface ApprovalRequest {
  /** Optional fail-closed deadline for a safety check in an automatic run. */
  timeoutMs?: number
  title: string
  body: string
  /**
   * A markdown section (e.g. a PR description) rendered separately from
   * {@link body}'s plain-text block, so it parses as markdown instead of
   * showing literal `#`/`*` characters.
   */
  bodyMarkdown?: string
  /** Explanatory copy rendered outside the monospaced command block when set. */
  bodyAdvice?: string
  /** Call-to-action or trailing context rendered below the command block when set. */
  bodyFooter?: string
  type: 'shell' | 'mcp' | 'web' | 'pii' | 'review-spend'
  /** Main-produced marker for a structured GitHub write with an explicit target. */
  protectedGithubWrite?: true
  allowRemember?: boolean
  /** Host producer certifies that an approve-once response authorizes only this concrete request. */
  interactiveClientApproval?: 'once'
  /** An explicit Always Ask call, not an origin grant or a remote approval. */
  explicitWebReview?: 'fetch_url' | 'browser_navigate'
  rememberLabel?: string
  /** Initial checkbox state; never changes a user's choice on a live batch. */
  rememberDefault?: boolean
  /** Host-owned grant identity, so matching labels cannot batch unrelated permissions. */
  rememberSubject?: string
  /** Action label for one request. Batches retain a neutral count label. */
  approveLabel?: string
  /**
   * Hide the body behind a "Show details" disclosure, so the prompt leads with
   * the decision rather than the command. Honoured only for a single-request
   * prompt; a coalesced batch always shows every body.
   */
  collapseDetails?: boolean
  /**
   * Label for a secondary approve button that approves *only this request*
   * (`remember: false`), leaving the primary button to carry the broader grant
   * (`remember: true`) with no checkbox. Like {@link collapseDetails} it is
   * honoured only for a single-request prompt: in a mixed batch the primary
   * button falls back to the checkbox, so an unrelated request can never be
   * swept into a grant the user answered for something else.
   */
  approveOnceLabel?: string
  /** Intentional Settings-owned flow that must prompt above the open Settings dialog. */
  showWhileSettingsOpen?: boolean
  /** Interrupt ordinary batches and require a separate decision. */
  standalone?: boolean
  /** Offer a bounded main-process lease for exact retries in this turn tree. */
  allowTurnTreeLease?: boolean
  /** User-facing lease scope; required whenever `allowTurnTreeLease` is true. */
  turnTreeLeaseLabel?: string
  /** Whether approving also grants the bounded task lease without another user action. */
  turnTreeLeaseDefault?: boolean
  /**
   * What the offered lease would actually cover — the exact command, not the
   * display label. Required whenever `allowTurnTreeLease` is true.
   *
   * The label is a fixed string shared by every shell prompt, so it cannot tell
   * two batched requests apart. A batch settles with ONE tick box but issues one
   * lease per request, so without a per-request identity a single tick would
   * grant leases for unrelated commands under a label reading "this task". The
   * renderer hides the box unless every batched request shares this subject —
   * the same coherence rule `rememberLabel` gets, on a value that discriminates.
   */
  turnTreeLeaseSubject?: string
  /** Secret-free operation or tool name stored in the durable decision log. */
  subject?: string
  /** Scope the decision applies at, such as `sandbox` or `external`. */
  scope?: string
  /**
   * Why this prompt is interrupting the user, recorded to the durable decision
   * log so interruptions can be counted by cause rather than estimated. Every
   * interactive gate path should set it; see `@shared/threads/prompt-cause.ts`.
   *
   * Distinct from `reasons` below: this is the fixed taxonomy slug the report
   * aggregates on, while `reasons` is the free-text detail of *this* request.
   */
  cause?: PromptCause
  /**
   * Why the prompt was raised, recorded verbatim on the decision-log line this
   * answer produces. Durable shell decisions omit the command itself
   * (`SHELL_DECISION_SUBJECT`), so a gate that can name *what* it is asking
   * about — the paths a read touches, the origin a fetch reaches — passes it
   * here to leave the answer legible in the log. Redacted at record time; keep
   * it secret-free at the call site anyway.
   */
  reasons?: string[]
  /**
   * Set only when workspace trust is the one closed gate: the command would have
   * run without this prompt in a trusted project. The renderer says so on the
   * prompt and offers to trust; trusting goes through
   * {@link pendingWorkspaceTrustOffer}, which reads this root from the main-held
   * request, never from the renderer. Trusting does not answer the prompt.
   */
  workspaceTrustOffer?: { root: string }
  /** Audit-only permission facts captured when the shell prompt opens. */
  shellContext?: {
    sandboxAvailable: boolean
    autoRunEnabled: boolean
    workspaceTrusted: boolean
    guardedYolo: boolean
    networkScopeActive: boolean
  }
  /**
   * Bridged ACP tool call this prompt gates, when the caller knows it. Kept on
   * the in-flight waiter so turn bookkeeping can leave that tool call open
   * while a prompt that outlived the turn is still answerable. Never rendered.
   */
  toolCallId?: string
  /** Exact host bridge request identity; audit-only, never an ACP card ID. */
  bridgeExecutionId?: string
}

/** Explicit host capabilities, never a display title or a client-supplied tool label. */
export function supportsInteractiveClientApproval(req: ApprovalRequest): boolean {
  return (
    (req.type === 'shell' && req.subject === SHELL_DECISION_SUBJECT) ||
    (req.interactiveClientApproval === 'once' && req.turnTreeLeaseDefault !== true)
  )
}

export interface ApprovalResponse {
  /** Set only by an authenticated interactive decision transport. */
  device?: HumanDecisionPrincipal
  approved: boolean
  remember: boolean
  /** Scope selected for this approval; absent is the backwards-compatible one-shot grant. */
  grantScope?: 'once' | 'turn-tree'
  /**
   * How the prompt settled; omitted by external handlers means a user decision.
   * Ordinary prompts have no deadline; automatic-run safety checks may time out.
   */
  resolution?: 'user' | 'timeout' | 'window-closed' | 'unavailable'
}

export type ConfirmDesktopApproval = (
  sender: WebContents,
  request: ApprovalRequest,
  proposed: ApprovalResponse,
  signal: AbortSignal,
) => Promise<boolean>

export type ChooseDesktopApproval = (
  sender: WebContents,
  request: ApprovalRequest,
  signal: AbortSignal,
) => Promise<unknown>

/** The navigation gate only offers this exact-origin choice for a real chat scope. */
function usesProtectedBrowserNavigationChoice(request: ApprovalRequest): boolean {
  if (
    request.type !== 'mcp' ||
    request.cause !== 'browser-navigation' ||
    request.scope !== 'external' ||
    request.subject !== request.body ||
    request.allowRemember !== true ||
    request.allowTurnTreeLease ||
    request.turnTreeLeaseDefault ||
    request.approveOnceLabel !== undefined ||
    request.workspaceTrustOffer !== undefined
  )
    return false
  try {
    const origin = webOriginKey(parseFetchUrl(request.body))
    return request.rememberSubject === origin && request.rememberLabel === `Always allow ${origin}`
  } catch {
    return false
  }
}

/** Explicit-target PR writes support only the existing one-shot decision. */
function usesProtectedGithubWriteChoice(request: ApprovalRequest): boolean {
  return (
    request.protectedGithubWrite === true &&
    request.type === 'mcp' &&
    request.cause === 'github-write' &&
    (request.subject === 'gh_pr_merge' ||
      request.subject === 'gh_pr_comment' ||
      request.subject === 'gh_pr_resolve_review_thread') &&
    Boolean(request.approveLabel) &&
    request.allowRemember !== true &&
    !request.allowTurnTreeLease &&
    !request.turnTreeLeaseDefault &&
    request.approveOnceLabel === undefined &&
    request.workspaceTrustOffer === undefined
  )
}

export function usesProtectedDesktopChoices(request: ApprovalRequest): boolean {
  // Relayed approval details are loosely parsed; validate this marker at the
  // main-process boundary rather than assuming its static type survived transit.
  const explicitWebReview: unknown = request.explicitWebReview
  if (explicitWebReview !== undefined) {
    if (
      (explicitWebReview !== 'fetch_url' && explicitWebReview !== 'browser_navigate') ||
      request.type !== 'mcp' ||
      request.cause !== 'mcp-tool' ||
      request.subject !== explicitWebReview ||
      request.scope !== undefined ||
      request.allowRemember !== false ||
      request.rememberLabel !== undefined ||
      request.rememberSubject !== undefined ||
      request.interactiveClientApproval !== undefined ||
      request.workspaceTrustOffer !== undefined ||
      request.approveOnceLabel !== undefined ||
      request.allowTurnTreeLease ||
      request.turnTreeLeaseDefault
    )
      return false
    try {
      parseFetchUrl(request.body)
      return true
    } catch {
      return false
    }
  }
  // Only the fetch gate supplies this shape. Never infer a web grant from
  // the prompt title, a browser navigation, or the renderer's proposed scope.
  if (request.type === 'web') {
    if (
      request.cause !== 'web-origin' ||
      request.scope !== 'external' ||
      request.interactiveClientApproval !== 'once' ||
      request.workspaceTrustOffer !== undefined ||
      request.allowTurnTreeLease ||
      request.turnTreeLeaseDefault ||
      request.approveOnceLabel !== undefined
    )
      return false
    try {
      const origin = webOriginKey(parseFetchUrl(request.body))
      return (
        request.subject === origin &&
        (!request.allowRemember || request.rememberLabel === `Always allow ${origin}`) &&
        (request.rememberSubject === undefined || request.rememberSubject === origin)
      )
    } catch {
      return false
    }
  }
  if (request.cause === 'browser-navigation') return usesProtectedBrowserNavigationChoice(request)
  if (request.cause === 'github-write') return usesProtectedGithubWriteChoice(request)
  // Preserve special two-tier prompts unless the protected view can name their
  // explicit persistent scope. Workspace trust has a separate workflow.
  const canNameRemember = Boolean(request.rememberLabel && request.rememberSubject)
  const canNameTaskScope = Boolean(request.turnTreeLeaseLabel && request.turnTreeLeaseSubject)
  const supportsExistingGrant =
    (request.approveOnceLabel === undefined ||
      (request.allowRemember === true && canNameRemember)) &&
    (request.allowRemember !== true || canNameRemember) &&
    (request.allowTurnTreeLease !== true || canNameTaskScope)
  return (
    request.type === 'shell' &&
    request.subject === SHELL_DECISION_SUBJECT &&
    request.workspaceTrustOffer === undefined &&
    supportsExistingGrant
  )
}

export function protectedDesktopChoices(request: ApprovalRequest): ProtectedChoice[] {
  if (!usesProtectedDesktopChoices(request)) return []
  if (request.explicitWebReview !== undefined) return [{ id: 'once', label: 'Allow once' }]
  if (request.type === 'web') {
    const options: ProtectedChoice[] = [{ id: 'once', label: 'Allow once' }]
    if (request.allowRemember === true && request.rememberLabel) {
      options.push({ id: 'remember', label: request.rememberLabel })
    }
    return options
  }
  if (request.cause === 'browser-navigation' && request.rememberLabel) {
    return [
      { id: 'once', label: 'Allow for this chat' },
      { id: 'remember', label: request.rememberLabel },
    ]
  }
  if (request.cause === 'github-write') {
    return [{ id: 'once', label: request.approveLabel ?? 'Allow once' }]
  }
  const choices: ProtectedChoice[] = [
    { id: 'once', label: request.approveOnceLabel ?? 'Allow once' },
  ]
  if (
    request.allowTurnTreeLease === true &&
    request.turnTreeLeaseLabel &&
    request.turnTreeLeaseSubject
  ) {
    if (request.scope === 'sandbox' || request.scope === 'external') {
      choices.push({
        id: 'turn-tree',
        label:
          request.scope === 'external' ? 'Allow repeats outside sandbox' : 'Allow for this task',
        description: request.turnTreeLeaseLabel,
      })
    } else {
      // The project-read option uses the same internal ID but is not a rerun grant.
      choices.push({ id: 'turn-tree', label: request.turnTreeLeaseLabel })
    }
  }
  if (request.allowRemember === true && request.rememberLabel && request.rememberSubject) {
    choices.push({ id: 'remember', label: request.rememberLabel })
  }
  return choices
}

export async function confirmDesktopChoice(
  request: ApprovalRequest,
  signal: AbortSignal,
  choose: () => Promise<unknown>,
): Promise<ApprovalResponse | 'deferred'> {
  if (signal.aborted || !usesProtectedDesktopChoices(request)) return DESKTOP_DENIED
  try {
    const selected = await choose()
    signal.throwIfAborted()
    if (selected === 'deferred') return 'deferred'
    if (!protectedDesktopChoices(request).some((choice) => choice.id === selected))
      return DESKTOP_DENIED
    return proposedDesktopApproval(
      request,
      true,
      selected === 'remember',
      selected === 'turn-tree' ? 'turn-tree' : 'once',
    )
  } catch {
    return DESKTOP_DENIED
  }
}

const DENIED: ApprovalResponse = { approved: false, remember: false }
const DESKTOP_DENIED: ApprovalResponse = { approved: false, remember: false, resolution: 'user' }

export function proposedDesktopApproval(
  request: ApprovalRequest,
  approved: boolean,
  remember: boolean | undefined,
  grantScope: 'once' | 'turn-tree' | undefined,
): ApprovalResponse {
  if (!approved) return DESKTOP_DENIED
  if (remember && request.allowRemember !== true && !request.approveOnceLabel) {
    throw new IpcValidationError('This approval cannot be remembered')
  }
  if (grantScope === 'turn-tree' && request.allowTurnTreeLease !== true) {
    throw new IpcValidationError('This approval cannot grant a turn-tree lease')
  }
  return {
    approved: true,
    remember: remember === true,
    resolution: 'user',
    ...(grantScope ? { grantScope } : {}),
  }
}

export async function confirmDesktopProposal(
  request: ApprovalRequest,
  proposed: ApprovalResponse,
  signal: AbortSignal,
  confirm: (
    request: ApprovalRequest,
    proposed: ApprovalResponse,
    signal: AbortSignal,
  ) => Promise<boolean>,
): Promise<ApprovalResponse> {
  if (!proposed.approved || signal.aborted) return DESKTOP_DENIED
  try {
    if (await confirm(request, proposed, signal)) {
      signal.throwIfAborted()
      return proposed
    }
  } catch {
    // A failed trusted confirmation is a denial, never renderer consent.
  }
  return DESKTOP_DENIED
}

/**
 * Fingerprint for coalescing identical in-flight approval prompts. Parallel tool
 * calls (and ACP `session/request_permission` bursts) often ask the same question
 * twice; one dialog row should answer every waiter.
 */
export function approvalDedupeKey(req: ApprovalRequest): string {
  return JSON.stringify({
    timeoutMs: req.timeoutMs ?? null,
    title: req.title,
    body: req.body,
    bodyMarkdown: req.bodyMarkdown ?? '',
    bodyAdvice: req.bodyAdvice ?? '',
    bodyFooter: req.bodyFooter ?? '',
    type: req.type,
    protectedGithubWrite: req.protectedGithubWrite ?? false,
    explicitWebReview: req.explicitWebReview ?? null,
    allowRemember: req.allowRemember ?? false,
    rememberLabel: req.rememberLabel ?? '',
    rememberDefault: req.rememberDefault ?? false,
    rememberSubject: req.rememberSubject ?? '',
    approveLabel: req.approveLabel ?? '',
    collapseDetails: req.collapseDetails ?? false,
    approveOnceLabel: req.approveOnceLabel ?? '',
    // Part of the key so two prompts that read alike but are *about* different
    // things can never share one answer — and one recorded line.
    reasons: req.reasons ?? [],
    showWhileSettingsOpen: req.showWhileSettingsOpen ?? false,
    standalone: req.standalone ?? false,
    allowTurnTreeLease: req.allowTurnTreeLease ?? false,
    turnTreeLeaseLabel: req.turnTreeLeaseLabel ?? '',
    turnTreeLeaseDefault: req.turnTreeLeaseDefault ?? false,
    turnTreeLeaseSubject: req.turnTreeLeaseSubject ?? '',
    workspaceTrustOffer: req.workspaceTrustOffer?.root ?? '',
  })
}

/**
 * Transport that actually asks for approval. The GUI registers a
 * BrowserWindow/IPC handler (see {@link initApproval}); a headless host (the ACP
 * agent) registers one that maps to its own permission channel. With no handler
 * set, approvals are denied rather than left hanging.
 */
export type ApprovalHandler = (
  req: ApprovalRequest,
  signal?: AbortSignal,
) => Promise<ApprovalResponse>

let handler: ApprovalHandler | null = null
interface ScopedApprovalHandler {
  readonly handler: ApprovalHandler
  readonly dedupePrefix: string
}

const scopedHandler = new AsyncLocalStorage<ScopedApprovalHandler>()

/** The turn a prompt asked on behalf of, when it runs in another process. */
interface ApprovalOwner {
  readonly projectId: string
  readonly threadId: string
}
const approvalOwner = new AsyncLocalStorage<ApprovalOwner>()

/**
 * Ask on behalf of a turn that runs in another process (the turn host,
 * `docs/plans/local-turn-worker.md`): the prompt is filed under that thread and
 * project exactly as an in-process turn's would be, though no run of this
 * process owns it.
 */
export function runWithApprovalOwner<T>(owner: ApprovalOwner, fn: () => T): T {
  return approvalOwner.run(owner, fn)
}

function promptThreadId(): string | null {
  return approvalOwner.getStore()?.threadId ?? getActiveRunThread()
}

function promptProjectId(): string | undefined {
  return approvalOwner.getStore()?.projectId ?? getThreadExecutionContext()?.projectId
}
let nextScopedHandlerId = 0

/** Scope non-interactive approvals to one headless run without replacing the desktop handler. */
export function runWithApprovalHandler<T>(next: ApprovalHandler, fn: () => T): T {
  nextScopedHandlerId++
  return scopedHandler.run(
    { handler: next, dedupePrefix: `headless-${String(nextScopedHandlerId)}` },
    fn,
  )
}

/** In-flight coalesced approvals keyed by {@link approvalDedupeKey}. */
interface InflightApproval {
  timer?: ReturnType<typeof setTimeout>
  /** Aborts the underlying handler prompt once every waiter has left. */
  controller: AbortController
  request: ApprovalRequest
  waiters: Set<InflightWaiter>
}

interface InflightWaiter {
  bridgeOwnerId: string | undefined
  /** Revocation ownership survives detaching turn-end audit attribution. */
  readonly ownerThreadId: string | null
  bridgeExecutionId?: string
  resolve: (response: ApprovalResponse) => void
  signal: AbortSignal | undefined
  onAbort: () => void
  cancel: (source: string) => void
  /** Thread that opened this waiter; used to dismiss orphans when the turn ends. */
  threadId: string | null
  /**
   * Set on the waiter that stands in for an abandoned caller: it keeps the
   * shared prompt open and, when the user answers, records the verdict under
   * this key instead of returning it to anyone. Never a real caller.
   */
  ledgerKey?: string
  /**
   * Bridged ACP tool call whose approval this waiter opened, when known. Turn
   * bookkeeping uses it to leave the tool call open — rather than settling it
   * "interrupted" — while the prompt that outlived the turn is still up.
   */
  toolCallId?: string
}

// Audit routing survives abort callbacks invoked outside the originating async context.
// Keep this internal so it is neither rendered nor accepted as tool configuration.
const approvalAuditIdentities = new WeakMap<
  ApprovalRequest,
  {
    projectId?: string
    threadId?: string
  }
>()

const inflight = new Map<string, InflightApproval>()

/**
 * Verdicts whose callers were gone by the time the user answered, keyed by
 * thread + execution root + the prompt's own dedupe key — "the same command in
 * the same directory of the same thread". Consumed by the first identical
 * request within {@link ABANDONED_VERDICT_TTL_MS}; one answer authorises one
 * run, exactly as it would have had the caller stayed. Session-only, like the
 * rest of this module's state.
 */
interface StoredVerdict {
  bridgeOwnerId: string | undefined
  response: ApprovalResponse
  settledAt: number
  ownerThreadId: string | null
}

const abandonedVerdicts = new Map<string, StoredVerdict>()
let approvalClock: () => number = () => Date.now()

/** Test helper — replace the clock the abandoned-verdict window is measured on. */
export function setApprovalClockForTest(clock: (() => number) | null): void {
  approvalClock = clock ?? ((): number => Date.now())
}

/** Test helper — forget every stored verdict. */
export function clearAbandonedVerdictsForTest(): void {
  abandonedVerdicts.clear()
}

function abandonedVerdictKey(threadId: string, promptKey: string): string {
  return `${threadId}\u0000${getAgentExecutionRoot() ?? ''}\u0000${promptKey}`
}

function storeAbandonedVerdict(
  ledgerKey: string,
  response: ApprovalResponse,
  ownerThreadId: string | null,
  bridgeOwnerId: string | undefined,
): void {
  const now = approvalClock()
  for (const [key, entry] of abandonedVerdicts) {
    if (now - entry.settledAt > ABANDONED_VERDICT_TTL_MS) abandonedVerdicts.delete(key)
  }
  abandonedVerdicts.set(ledgerKey, { response, settledAt: now, ownerThreadId, bridgeOwnerId })
}

function takeAbandonedVerdict(ledgerKey: string): ApprovalResponse | null {
  const entry = abandonedVerdicts.get(ledgerKey)
  if (!entry) return null
  abandonedVerdicts.delete(ledgerKey)
  if (approvalClock() - entry.settledAt > ABANDONED_VERDICT_TTL_MS) return null
  return entry.response
}

/** How many prompts are being held open for abandoned callers (diagnostics/tests). */
export function parkedApprovalCount(): number {
  let count = 0
  for (const entry of inflight.values()) {
    for (const waiter of entry.waiters) if (waiter.ledgerKey !== undefined) count++
  }
  return count
}

/** A stored verdict handed to an identical retry: the user's answer, replayed. */
function recordReplayedDecision(req: ApprovalRequest, response: ApprovalResponse): void {
  const projectId = response.device ? promptProjectId() : undefined
  recordDecision({
    kind: req.type,
    ...(projectId ? { projectId } : {}),
    ...approvalAuditIdentities.get(req),
    actor: response.device ? humanDecisionActor(response.device) : 'user',
    verdict: response.approved ? 'approved' : 'denied',
    subject: req.subject ?? req.title,
    ...(req.scope ? { scope: req.scope } : {}),
    ...(req.cause ? { cause: req.cause } : {}),
    ...(req.reasons?.length ? { reasons: req.reasons } : {}),
    ...(req.toolCallId ? { toolCallId: req.toolCallId } : {}),
    ...(req.bridgeExecutionId ? { bridgeExecutionId: req.bridgeExecutionId } : {}),
    ...(req.shellContext ? { detail: { shellContext: req.shellContext } } : {}),
    remembered: response.remember,
    source: response.device
      ? `${humanDecisionSource(response.device)}; abandoned-call-replay`
      : 'abandoned-call-replay',
  })
}

/** Best-effort: persistence never blocks the approval flow it describes. */
function recordApprovalDecision(
  req: ApprovalRequest,
  response: ApprovalResponse,
  resolutionOverride?: string,
  toolCallIds: string[] = [],
  bridgeExecutionIds?: string[],
): void {
  const resolution = resolutionOverride ?? response.resolution ?? 'user'
  // A shared prompt can outlive its original caller. Attribute its answer to
  // the remaining waiters, not the caller whose request supplied the UI copy.
  const bridgeExecutionId =
    bridgeExecutionIds === undefined
      ? req.bridgeExecutionId
      : bridgeExecutionIds.length === 1
        ? bridgeExecutionIds[0]
        : undefined
  // Phone decisions belong to the run even when another project is selected.
  // Preserve other hosts' existing audit routing, including headless isolation.
  const projectId = response.device ? promptProjectId() : undefined
  recordDecision({
    kind: req.type,
    ...(projectId ? { projectId } : {}),
    ...approvalAuditIdentities.get(req),
    actor:
      resolution === 'user'
        ? response.device
          ? humanDecisionActor(response.device)
          : 'user'
        : 'system',
    verdict:
      resolution === 'user'
        ? response.approved
          ? 'approved'
          : 'denied'
        : resolution === 'timeout'
          ? 'timeout'
          : resolution === 'deferred'
            ? 'deferred'
            : 'cancelled',
    subject: req.subject ?? req.title,
    ...(req.scope ? { scope: req.scope } : {}),
    ...(req.cause ? { cause: req.cause } : {}),
    ...(req.reasons?.length ? { reasons: req.reasons } : {}),
    ...(req.toolCallId ? { toolCallId: req.toolCallId } : {}),
    ...(bridgeExecutionId ? { bridgeExecutionId } : {}),
    ...(req.shellContext || toolCallIds.length > 0 || (bridgeExecutionIds?.length ?? 0) > 0
      ? {
          detail: {
            ...(req.shellContext ? { shellContext: req.shellContext } : {}),
            toolCallIds,
            bridgeExecutionIds,
          },
        }
      : {}),
    remembered: response.remember,
    ...(resolution === 'user'
      ? response.device
        ? { source: humanDecisionSource(response.device) }
        : {}
      : { source: resolution }),
  })
}

/** Whether a prompt asked now has a window to go to. */
export function canRequestApproval(): boolean {
  return (scopedHandler.getStore()?.handler ?? handler) !== null
}

export function setApprovalHandler(next: ApprovalHandler | null): void {
  handler = next
  // Drop coalesced waiters when the transport is torn down (tests / shutdown) so
  // the next handler never inherits a stale shared prompt.
  if (!next) {
    for (const entry of inflight.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.controller.abort()
      for (const waiter of entry.waiters) {
        waiter.signal?.removeEventListener('abort', waiter.onAbort)
        // A parked prompt torn down with the transport was never answered;
        // storing a denial would replay one the user did not give.
        if (waiter.ledgerKey !== undefined) continue
        waiter.resolve(DENIED)
      }
    }
    inflight.clear()
    abandonedVerdicts.clear()
    abortAllAcpPermissions()
  }
}

function settleInflight(
  key: string,
  entry: InflightApproval,
  response: ApprovalResponse,
  req: ApprovalRequest,
): void {
  if (inflight.get(key) !== entry) return
  // One host-owned response identity per decision, shared by every coalesced
  // waiter and any parked replay. A handler may reuse its response object;
  // that must not make a genuinely new approval reuse an old grant receipt.
  const decision = { ...response }
  inflight.delete(key)
  if (entry.timer) clearTimeout(entry.timer)
  // One shared prompt → one audit event (not one per coalesced waiter).
  const toolCallIds = [
    ...new Set(
      [...entry.waiters].flatMap((waiter) => (waiter.toolCallId ? [waiter.toolCallId] : [])),
    ),
  ]
  const bridgeExecutionIds = [
    ...new Set(
      [...entry.waiters].flatMap((waiter) =>
        waiter.bridgeExecutionId ? [waiter.bridgeExecutionId] : [],
      ),
    ),
  ]
  recordApprovalDecision(req, response, undefined, toolCallIds, bridgeExecutionIds)
  for (const waiter of entry.waiters) {
    waiter.signal?.removeEventListener('abort', waiter.onAbort)
    waiter.resolve(decision)
  }
  entry.waiters.clear()
}

/**
 * Dismiss every in-flight approval waiter owned by `threadId` (deny + tear down
 * the dialog when no other threads remain on the shared prompt).
 *
 * Called when an agent turn ends while a prompt is still open — e.g. an ACP
 * agent abandoned a bridged `run_shell` MCP call, streamed a summary, and
 * stopped the turn, leaving Copse's "Run outside sandbox?" modal orphaned.
 * Detectable in the UI as completed turn output (incl. Sandbox Network Audit)
 * behind a still-modal approval.
 *
 * Real waiters keep their old verdict: turn end is a cancel. Parked stand-ins
 * (`ledgerKey` set) keep the prompt open so the user can still answer and the
 * agent's identical retry can reuse that verdict — turn end must not invent a
 * denial underneath a still-open dialog. Aborted waiters already ran onAbort
 * (park, ledger, or denial); looping them here only double-records, so they
 * are skipped too.
 */
export function cancelApprovalsForThread(threadId: string): number {
  let cancelled = 0
  for (const entry of [...inflight.values()]) {
    for (const waiter of [...entry.waiters]) {
      if (waiter.threadId !== threadId) continue
      // Parked stand-in: the caller is gone, the prompt is for the retry. Leave
      // it alone — releaseParkedApprovalsForThread detaches the thread id after.
      if (waiter.ledgerKey !== undefined) continue
      // Aborted waiters already ran onAbort (park, ledger, or denial); running
      // it again would double-record and misreport the dialog as dismissed.
      if (waiter.signal?.aborted) continue
      waiter.onAbort()
      cancelled++
    }
  }
  return cancelled
}

/**
 * Revoke pending and saved approvals for Stop or thread deletion. Ordinary
 * completion preserves abandoned-call answers for retries in the same task.
 */
export function discardApprovalsForThread(threadId: string, source = 'thread-deleted'): number {
  let discarded = 0
  for (const entry of [...inflight.values()]) {
    for (const waiter of [...entry.waiters]) {
      if (waiter.ownerThreadId !== threadId) continue
      waiter.cancel(source)
      discarded++
    }
  }
  // Stop also revokes an answer already given to a detached caller. Otherwise
  // an identical request on a later turn could consume pre-Stop authority.
  for (const [key, verdict] of abandonedVerdicts) {
    if (verdict.ownerThreadId === threadId) abandonedVerdicts.delete(key)
  }
  return discarded
}

/** Retiring a pooled bridge must not cancel a later native turn's questions. */
export function discardApprovalsForBridge(bridgeOwnerId: string, source: string): void {
  for (const entry of [...inflight.values()]) {
    for (const waiter of [...entry.waiters]) {
      if (waiter.bridgeOwnerId === bridgeOwnerId) waiter.cancel(source)
    }
  }
  for (const [key, verdict] of abandonedVerdicts) {
    if (verdict.bridgeOwnerId === bridgeOwnerId) abandonedVerdicts.delete(key)
  }
}

/** How many in-flight approval waiters are attributed to `threadId`. */
export function pendingApprovalCountForThread(threadId: string): number {
  let count = 0
  for (const entry of inflight.values()) {
    for (const waiter of entry.waiters) {
      if (waiter.threadId === threadId) count++
    }
  }
  return count
}

/** Read-only details of decisions currently waiting for a thread. */
export function pendingApprovalRequestsForThread(
  threadId: string,
): Array<Pick<ApprovalRequest, 'title' | 'body' | 'bodyAdvice' | 'bodyFooter'>> {
  const requests: Array<Pick<ApprovalRequest, 'title' | 'body' | 'bodyAdvice' | 'bodyFooter'>> = []
  for (const entry of inflight.values()) {
    if ([...entry.waiters].some((waiter) => waiter.threadId === threadId)) {
      requests.push({
        title: entry.request.title,
        body: entry.request.body,
        ...(entry.request.bodyAdvice === undefined ? {} : { bodyAdvice: entry.request.bodyAdvice }),
        ...(entry.request.bodyFooter === undefined ? {} : { bodyFooter: entry.request.bodyFooter }),
      })
    }
  }
  return requests
}

/**
 * Ask the user (or registered handler) for approval. Identical in-flight requests
 * share one underlying prompt — the first call opens it; later duplicates wait on
 * the same answer. The prompt stays open until the user responds, the window
 * closes, or every waiter aborts (e.g. Stop / ACP `$/cancel_request`). There is
 * no deadline unless the caller explicitly sets a safety-check timeout. A timed
 * out prompt is dismissed as it denies; ordinary interactive prompts stay open.
 *
 * While the prompt is open the active run's sliding idle deadline is paused so a
 * long think-before-click cannot abort the turn (and cancel the dialog) underneath
 * the user.
 *
 * Settled outcomes are appended to the durable decision log (best-effort).
 */
/**
 * Queue this request instead of prompting, when the thread is running
 * unattended. Returns null for the ordinary interactive case so the caller falls
 * through to the normal handler.
 *
 * Always rejects — never resolves — because every gate caller reads
 * `approved === false` as "the user declined" and carries on quietly. A resolved
 * denial would drop the request on the floor after telling nobody; the thrown
 * {@link DeferredApprovalError} is what makes a deferral impossible to swallow
 * (plan Decision 3).
 *
 * If the queue write fails we return null and let the modal happen. Blocking an
 * unattended run is bad; telling the agent something was queued when it was not
 * is worse, because the request would then exist nowhere at all.
 */
/**
 * Queue the request and tell the agent, instead of opening a modal nobody is
 * there to answer.
 *
 * Always throws on the happy path — never resolves — because every gate caller
 * reads `approved === false` as "the user declined" and carries on quietly. A
 * resolved denial would drop the request on the floor after telling nobody; the
 * thrown {@link DeferredApprovalError} is what makes a deferral impossible to
 * swallow by accident (plan Decision 3).
 *
 * If the queue write fails, fall back to prompting. Blocking an unattended run
 * is bad, but telling the agent something was queued when it was not is worse:
 * the request would then exist nowhere at all.
 */
async function deferInsteadOfPrompting(
  req: ApprovalRequest,
  threadId: string,
  projectId: string | null,
  prompt: () => Promise<ApprovalResponse>,
): Promise<ApprovalResponse> {
  let entryId: string
  try {
    const entry = await deferApproval(
      {
        threadId,
        kind: req.type,
        title: req.title,
        subject: req.subject ?? req.title,
        ...(req.cause !== undefined ? { cause: req.cause } : {}),
        ...(req.reasons?.length ? { reasons: req.reasons } : {}),
        ...(req.scope !== undefined ? { scope: req.scope } : {}),
      },
      // The run's own project, not whichever one the window has open: a
      // schedule can fire in a background project, and Context and the status
      // tool read the queue by the thread's project.
      { projectId },
    )
    entryId = entry.id
  } catch (error) {
    console.warn('[approval] could not queue a deferral; prompting instead:', error)
    return prompt()
  }
  recordApprovalDecision(req, DENIED, 'deferred')
  throw new DeferredApprovalError(
    entryId,
    deferredApprovalMessage({ id: entryId, title: req.title, reasons: req.reasons }),
  )
}

type ApprovalResolution = NonNullable<ApprovalResponse['resolution']>

/** How the last prompt opened inside {@link observeApprovalResolutions} settled. */
interface ApprovalResolutionObserver {
  last?: ApprovalResolution
}

const resolutionObserver = new AsyncLocalStorage<ApprovalResolutionObserver>()

/**
 * Run `fn` and report how the last approval prompt it opened settled, if any.
 * Gates collapse a prompt to a boolean, so this is how a caller tells a user's
 * "no" from a prompt that closed with no answer at all.
 */
export async function observeApprovalResolutions<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; lastResolution: ApprovalResolution | undefined }> {
  const observer: ApprovalResolutionObserver = {}
  const value = await resolutionObserver.run(observer, fn)
  return { value, lastResolution: observer.last }
}

export function requestApproval(
  req: ApprovalRequest,
  signal?: AbortSignal,
): Promise<ApprovalResponse> {
  const observer = resolutionObserver.getStore()
  const response = requestApprovalUnobserved(req, signal)
  if (!observer) return response
  return response.then((settled) => {
    // An external handler that omits the resolution answered as the user.
    observer.last = settled.resolution ?? 'user'
    return settled
  })
}

function requestApprovalUnobserved(
  req: ApprovalRequest,
  signal?: AbortSignal,
): Promise<ApprovalResponse> {
  const toolCallId = req.toolCallId ?? getApprovalToolCallId()
  const bridgeExecutionId = req.bridgeExecutionId ?? getBridgeExecutionId()
  req = {
    ...req,
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(bridgeExecutionId !== undefined ? { bridgeExecutionId } : {}),
  }
  // The turn's own project. Outside a turn there is none: the request is
  // audited only if a turn's thread later records it, and it can never defer
  // (deferral needs a run thread, and every run thread runs inside a turn).
  const projectId = promptProjectId() ?? null
  const threadId = promptThreadId()
  approvalAuditIdentities.set(req, {
    ...(projectId ? { projectId } : {}),
    ...(threadId ? { threadId } : {}),
  })
  if (signal?.aborted) return Promise.resolve(DENIED)
  // A command tool call shows that it is waiting on this answer (#3956).
  const settleCommandWait = beginCommandApprovalWait()
  const answered = (response: Promise<ApprovalResponse>): Promise<ApprovalResponse> =>
    settleCommandWait === null
      ? response
      : response.then(
          (value) => {
            settleCommandWait(value.approved)
            return value
          },
          (error: unknown) => {
            settleCommandWait(false)
            throw error
          },
        )
  // Unattended runs never open a modal (deferred-approvals.md Decision 6). This
  // is the one choke point every gate already funnels through, so intercepting
  // here covers shell, MCP, web, browser, PII, ACP and the rest without any of
  // them growing a second code path — and without a gate being able to forget.
  const deferringThread = promptThreadId()
  if (deferringThread !== null && isDeferralModeActive(deferringThread)) {
    // The same project the audit identity above resolved: the turn's, else
    // the no-project bucket. Never the window's active project.
    return answered(
      deferInsteadOfPrompting(req, deferringThread, projectId, () =>
        requestApprovalInteractive(req, signal),
      ),
    )
  }
  return answered(
    requestApprovalInteractive(req, signal).then((response) =>
      // Nobody answered, and the thread has gone unattended while the prompt
      // was open (a container run nobody attends any more, R5): defer it, as
      // it would have been had the run been unattended when it asked.
      response.resolution === 'unavailable' &&
      deferringThread !== null &&
      isDeferralModeActive(deferringThread)
        ? deferInsteadOfPrompting(req, deferringThread, projectId, () => Promise.resolve(response))
        : response,
    ),
  )
}

function requestApprovalInteractive(
  req: ApprovalRequest,
  signal?: AbortSignal,
): Promise<ApprovalResponse> {
  const scoped = scopedHandler.getStore()
  const activeHandler = scoped?.handler ?? handler
  if (!activeHandler) {
    const unavailable: ApprovalResponse = {
      approved: false,
      remember: false,
      resolution: 'unavailable',
    }
    recordApprovalDecision(req, unavailable)
    return Promise.resolve(unavailable)
  }

  const threadId = promptThreadId() ?? undefined
  return withRunDeadlinePaused(threadId, () =>
    requestApprovalUnpaused(
      req,
      activeHandler,
      signal,
      threadId ?? null,
      scoped?.dedupePrefix ?? 'desktop',
    ),
  )
}

function requestApprovalUnpaused(
  req: ApprovalRequest,
  activeHandler: ApprovalHandler,
  signal: AbortSignal | undefined,
  threadId: string | null,
  dedupePrefix: string,
): Promise<ApprovalResponse> {
  if (signal?.aborted) return Promise.resolve(DENIED)

  // An explicit id on the request wins; otherwise inherit the bridged ACP call
  // this execution serves (approval-tool-call-context.ts) so every gate the
  // call passes through — shell escalation, MCP, origin — attributes to it.
  const toolCallId = req.toolCallId ?? getApprovalToolCallId()

  // Equal questions from different tasks authorize different callers. Scope
  // every answer, including one-time answers, to the current execution identity
  // so a parked prompt or saved verdict cannot follow send-now into a new task.
  // Standalone consent belongs to one caller even if two clients happen to
  // present identical copy (for example, the same six-digit pairing code).
  const key = JSON.stringify([
    dedupePrefix,
    threadId,
    promptProjectId() ?? null,
    getAgentExecutionRoot(),
    getActiveRunTurnTreeId(),
    getApprovalOperationKey() ?? null,
    getApprovalBridgeOwnerId() ?? null,
    req.standalone ? randomUUID() : approvalDedupeKey(req),
  ])
  // Only a thread-attributed request can be parked and replayed: the ledger is
  // keyed by thread, and a headless/untracked caller has no retry to serve.
  const ledgerKey = threadId === null ? null : abandonedVerdictKey(threadId, key)

  // An identical request whose earlier call was abandoned, answered since: the
  // user already decided this. Checked before joining an open prompt, so a
  // retry that arrives while the prompt is still up simply joins it instead.
  if (ledgerKey !== null) {
    const stored = takeAbandonedVerdict(ledgerKey)
    if (stored) {
      recordReplayedDecision(req, stored)
      return Promise.resolve(stored)
    }
  }

  return new Promise<ApprovalResponse>((resolve, reject) => {
    // Register the waiter before invoking the handler so a synchronous settle
    // (tests, immediate deny) still reaches this caller.
    if (signal?.aborted) {
      resolve(DENIED)
      return
    }

    let entry = inflight.get(key)
    const isLeader = !entry
    if (!entry) {
      entry = { controller: new AbortController(), request: req, waiters: new Set() }
      inflight.set(key, entry)
    }
    const active = entry
    // A live retry of an abandoned call takes over as the prompt's consumer:
    // retire the stand-in, or the answer would be both delivered here and
    // stored for a further replay — one answer authorising two runs.
    if (ledgerKey !== null) {
      for (const other of active.waiters) {
        if (other.ledgerKey === ledgerKey) active.waiters.delete(other)
      }
    }

    const teardownIfIdle = (): void => {
      // Only tear down the shared prompt once nobody is left waiting — a
      // sibling tool call may still need the user's answer.
      if (active.waiters.size === 0 && inflight.get(key) === active) {
        inflight.delete(key)
        if (active.timer) clearTimeout(active.timer)
        active.controller.abort()
      }
    }

    const cancel = (source: string): void => {
      if (!active.waiters.has(waiter)) return
      active.waiters.delete(waiter)
      signal?.removeEventListener('abort', waiter.onAbort)
      recordApprovalDecision(req, DENIED, source)
      resolve(DENIED)
      teardownIfIdle()
    }
    const waiter: InflightWaiter = {
      bridgeOwnerId: getApprovalBridgeOwnerId(),
      resolve,
      signal,
      threadId,
      ownerThreadId: threadId,
      cancel,
      ...(req.bridgeExecutionId ? { bridgeExecutionId: req.bridgeExecutionId } : {}),
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      onAbort: () => {
        if (!active.waiters.has(waiter)) return
        const reason: unknown = signal?.reason
        const completed = reason instanceof AcpTurnEnded && reason.reason === 'completed'
        if (ledgerKey !== null && (completed || isAbandonedCallAbort(reason))) {
          active.waiters.delete(waiter)
          signal?.removeEventListener('abort', waiter.onAbort)
          // The caller is gone but the question stands: keep the prompt open
          // with a stand-in waiter that files the answer for the caller's
          // retry, and tell the caller so — this is not a denial.
          let retry: ApprovalPendingError['retry']
          if (![...active.waiters].some((other) => other.ledgerKey === ledgerKey)) {
            let settleAnswer: (response: ApprovalResponse) => void
            const settled = new Promise<ApprovalResponse>((resolve) => {
              settleAnswer = resolve
            })
            let answer: ApprovalResponse | undefined
            retry = {
              settled,
              available: (): boolean => {
                const stored = abandonedVerdicts.get(ledgerKey)
                return (
                  stored !== undefined &&
                  stored.response === answer &&
                  approvalClock() - stored.settledAt <= ABANDONED_VERDICT_TTL_MS
                )
              },
            }
            active.waiters.add(
              parkedWaiter(
                ledgerKey,
                threadId,
                active,
                teardownIfIdle,
                req,
                toolCallId,
                req.bridgeExecutionId,
                waiter.bridgeOwnerId,
                (response) => {
                  answer = response
                  settleAnswer(response)
                },
              ),
            )
          }
          recordDecision({
            kind: req.type,
            actor: 'system',
            verdict: 'requested',
            ...approvalAuditIdentities.get(req),
            subject: req.subject ?? req.title,
            ...(req.cause ? { cause: req.cause } : {}),
            ...(req.bridgeExecutionId ? { bridgeExecutionId: req.bridgeExecutionId } : {}),
            source: completed ? 'turn-completed' : 'client-abandoned',
            detail: { abortReason: reason instanceof Error ? reason.message : String(reason) },
          })
          reject(new ApprovalPendingError(req.title, retry))
          return
        }
        // Cancellation ends the question; completion only detaches its caller.
        cancel(reason instanceof AcpTurnEnded ? reason.reason : 'aborted')
      },
    }
    active.waiters.add(waiter)
    signal?.addEventListener('abort', waiter.onAbort, { once: true })

    if (!isLeader) return

    if (req.timeoutMs !== undefined) {
      active.timer = setTimeout(() => {
        settleInflight(
          key,
          active,
          { approved: false, remember: false, resolution: 'timeout' },
          req,
        )
        active.controller.abort()
      }, req.timeoutMs)
    }

    void activeHandler(req, active.controller.signal).then(
      (response) => {
        settleInflight(key, active, response, req)
      },
      () => {
        // Handler rejection must not hang waiters — transport failure, not a
        // user denial (see "Record audit evidence without inventing user denials").
        settleInflight(
          key,
          active,
          { approved: false, remember: false, resolution: 'unavailable' },
          req,
        )
      },
    )
  })
}

/**
 * The waiter that stands in for an abandoned caller. It has no signal of its
 * own: it leaves only when the prompt settles (the answer goes to the ledger)
 * or when the user stops/deletes its owning thread or the transport closes.
 * Normal turn completion leaves this stand-in alive for a later exact retry.
 */
function parkedWaiter(
  ledgerKey: string,
  threadId: string | null,
  entry: InflightApproval,
  teardownIfIdle: () => void,
  req: ApprovalRequest,
  toolCallId?: string,
  bridgeExecutionId?: string,
  bridgeOwnerId?: string,
  onSettled?: (response: ApprovalResponse) => void,
): InflightWaiter {
  const cancel = (source: string): void => {
    if (!entry.waiters.has(waiter)) return
    entry.waiters.delete(waiter)
    recordApprovalDecision(req, DENIED, source)
    onSettled?.({ approved: false, remember: false, resolution: 'unavailable' })
    teardownIfIdle()
  }
  const waiter: InflightWaiter = {
    bridgeOwnerId,
    threadId,
    ownerThreadId: threadId,
    cancel,
    signal: undefined,
    ledgerKey,
    ...(bridgeExecutionId ? { bridgeExecutionId } : {}),
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    resolve: (response) => {
      // A closed window or failed transport supplied no human decision.
      if (response.resolution === undefined || response.resolution === 'user') {
        storeAbandonedVerdict(ledgerKey, response, threadId, bridgeOwnerId)
      }
      onSettled?.(response)
    },
    onAbort: () => {
      cancel('aborted')
    },
  }
  return waiter
}

/**
 * Bridged ACP tool-call ids whose approval prompts are still answerable for
 * `threadId` — parked stand-ins from abandoned calls. Turn bookkeeping leaves
 * those calls open instead of settling them "interrupted" (#2332): the user
 * may still answer, and the agent's identical retry then completes the run.
 */
export function pendingApprovalParkedToolCallIds(threadId: string): Set<string> {
  const ids = new Set<string>()
  for (const entry of inflight.values()) {
    for (const waiter of entry.waiters) {
      if (waiter.threadId !== threadId) continue
      if (waiter.ledgerKey === undefined || waiter.toolCallId === undefined) continue
      ids.add(waiter.toolCallId)
    }
  }
  return ids
}

/**
 * Detach `threadId` from parked waiters whose prompts outlived its turn. The
 * turn's identity is gone by the time the user answers, so a verdict recorded
 * then must not attribute to it. The ledger key embeds the same thread id, so
 * an identical retry still claims the stored answer.
 */
export function releaseParkedApprovalsForThread(threadId: string): void {
  for (const entry of inflight.values()) {
    for (const waiter of entry.waiters) {
      if (waiter.threadId !== threadId) continue
      if (waiter.ledgerKey === undefined) continue
      waiter.threadId = null
    }
  }
}

/** Open desktop prompts that offer to trust their run's project, by prompt id. */
const workspaceTrustOffers = new Map<string, string>()

/**
 * The project root a still-open prompt offered to trust, or null. The renderer
 * names only the prompt; the root comes from the request main built, so a
 * renderer cannot trust a folder no prompt offered.
 */
export function pendingWorkspaceTrustOffer(id: string): string | null {
  return workspaceTrustOffers.get(id) ?? null
}

export function initApproval(
  win: BrowserWindow,
  ipcMain: IpcMain,
  alertUser: UserAlertSender,
  confirmDesktopApproval: ConfirmDesktopApproval,
  chooseDesktopApproval?: ChooseDesktopApproval,
): (target: object) => void {
  const pending = new Map<
    string,
    {
      request: ApprovalRequest
      owner: RendererPromptTarget
      resolve: (response: ApprovalResponse) => void
      abort: AbortController
    }
  >()
  const confirming = new Set<string>()
  const replay = new Map<string, { target: object; send: () => void }>()
  const settle = (id: string, response: ApprovalResponse): void => {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    replay.delete(id)
    entry.abort.abort()
    entry.resolve(response)
  }

  const openProtected = async (
    id: string,
    sender: WebContents,
    leaveDeferredPending: boolean,
  ): Promise<undefined | 'deferred'> => {
    const entry = pending.get(id)
    if (
      !chooseDesktopApproval ||
      !entry ||
      entry.owner !== sender ||
      !usesProtectedDesktopChoices(entry.request) ||
      confirming.has(id)
    ) {
      return undefined
    }
    confirming.add(id)
    let response: ApprovalResponse | 'deferred'
    try {
      const signal = entry.abort.signal
      response = await confirmDesktopChoice(entry.request, signal, () =>
        chooseDesktopApproval(sender, entry.request, signal),
      )
    } finally {
      confirming.delete(id)
    }
    if (response === 'deferred' && leaveDeferredPending) return 'deferred'
    if (pending.get(id) === entry) {
      settle(id, response === 'deferred' ? DESKTOP_DENIED : response)
    }
    return undefined
  }

  ipcMain.handle('approval:open-protected', async (event, ...rawArgs) => {
    try {
      assertMainFrameSender(event, win)
      const id = parseIpcArgs(approvalOpenProtectedSchema, rawArgs)
      return await openProtected(id, event.sender, true)
    } catch (err) {
      if (err instanceof IpcValidationError) return undefined
      throw err
    }
  })

  ipcMain.handle('approval:respond', async (event, ...rawArgs) => {
    try {
      // This only identifies an app-owned frame. It does not attest a user
      // gesture: model or project content could compromise that same frame.
      assertMainFrameSender(event, win)
      const [id, approved, remember, grantScope] = parseIpcArgs(approvalRespondSchema, rawArgs)
      const entry = pending.get(id)
      if (!entry) return
      const protectedChoice = chooseDesktopApproval && usesProtectedDesktopChoices(entry.request)
      if (protectedChoice && entry.owner !== event.sender) return
      if (!approved) {
        settle(id, DESKTOP_DENIED)
        return
      }
      if (protectedChoice) {
        // Old callers get the historical void response and fail-closed behavior.
        // Only the isolated chooser, not the renderer's proposed scope, can grant.
        await openProtected(id, event.sender, false)
        return
      }
      if (confirming.has(id)) return
      confirming.add(id)
      let response: ApprovalResponse
      try {
        response = await confirmDesktopProposal(
          entry.request,
          proposedDesktopApproval(entry.request, approved, remember, grantScope),
          entry.abort.signal,
          (request, answer, abort) => confirmDesktopApproval(event.sender, request, answer, abort),
        )
      } finally {
        confirming.delete(id)
      }
      if (pending.get(id) === entry) {
        settle(id, response)
      }
    } catch (err) {
      if (err instanceof IpcValidationError) return
      throw err
    }
    return undefined
  })

  // If the window goes away, deny everything still pending so callers unblock.
  win.on('closed', () => {
    for (const [id] of pending) {
      settle(id, { approved: false, remember: false, resolution: 'window-closed' })
    }
  })

  setApprovalHandler(
    (req, signal) =>
      new Promise<ApprovalResponse>((resolve) => {
        const id = randomUUID()
        // Attribute the request to the thread whose run triggered it so the
        // renderer can scope the prompt to that thread — a background thread's
        // approval must not pop a modal over whichever project is focused, it
        // shows a sidebar attention indicator instead (issue: cross-project
        // prompt leakage). Null when no run owns it (e.g. headless paths).
        const threadId = promptThreadId() ?? undefined
        // Default is the window `initApproval` captured (the main window). A
        // pop-out that triggered this prompt scopes a different target so the
        // dialog appears where the user is looking, not behind it
        // (`renderer-prompt-target.ts`).
        const dest = resolveRendererPromptTarget(win.webContents)
        if (dest.isDestroyed()) {
          resolve({ ...DENIED, resolution: 'window-closed' })
          return
        }
        const protectedGrantReview =
          chooseDesktopApproval !== undefined && usesProtectedDesktopChoices(req)
        // The local turn host strips persistent choices. Keep the desktop's
        // Activity detail and protected view consistent with the actual offer.
        const desktopRequest =
          protectedGrantReview && req.type === 'web' && req.subject && !req.allowRemember
            ? { ...req, bodyFooter: webApprovalDetails(req.subject, req.body, false).bodyFooter }
            : req
        const send = (): void => {
          if (!dest.isDestroyed())
            dest.send('agent:approval-request', {
              id,
              threadId,
              ...desktopRequest,
              protectedGrantReview,
            })
        }
        replay.set(id, { target: dest, send })
        if (req.workspaceTrustOffer) workspaceTrustOffers.set(id, req.workspaceTrustOffer.root)
        send()
        // Deliver the user's configured native alert channels. A repeating
        // Dock/taskbar animation stops on focus and also when this approval
        // settles for any reason. `dest` goes along so a notification click
        // surfaces the pop-out that holds this prompt, not the main window.
        const stopAlert = alertUser('interaction', req.title, threadId, dest)
        // No wall-clock timeout: the prompt stays until the user answers, the
        // window closes, or the caller's abort signal fires (Stop / cancel).
        // Auto-deny after 5 minutes previously let the agent keep turning under
        // a still-visible dialog (timeout never sent approval_cancelled).
        const onAbort = (): void => {
          if (!pending.has(id)) return
          settle(id, { approved: false, remember: false })
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        // The asking turn's project; outside a turn the prompt stays on the
        // desktop, never filed under whichever project the window shows.
        const projectId = promptProjectId()
        const removeDecision =
          projectId && threadId
            ? humanDecisions.register(
                projectId,
                threadId,
                {
                  id,
                  kind: 'approval',
                  title: req.title,
                  body: req.body,
                  ...(req.bodyAdvice !== undefined ? { advice: req.bodyAdvice } : {}),
                  ...(req.bodyFooter !== undefined ? { footer: req.bodyFooter } : {}),
                },
                (answer, device) => {
                  if (answer.kind === 'approval')
                    settle(id, {
                      approved: answer.approved,
                      remember: false,
                      grantScope: 'once',
                      resolution: 'user',
                      device,
                    })
                },
                {
                  // Other prompts can grant persistent authority on approved alone
                  // (for example provider-host consent). Keep them desktop/mobile-only
                  // until their semantics have a complete interactive-client projection.
                  interactiveClientSupported: supportsInteractiveClientApproval(req),
                },
              )
            : (): void => {}
        pending.set(id, {
          request: desktopRequest,
          owner: dest,
          abort: new AbortController(),
          resolve: (response) => {
            workspaceTrustOffers.delete(id)
            removeDecision()
            if (!dest.isDestroyed()) dest.send('agent:approval-cancelled', { id })
            signal?.removeEventListener('abort', onAbort)
            stopAlert()
            resolve(response)
          },
        })
      }),
  )
  return (target): void => {
    for (const request of replay.values()) {
      if (request.target === target) request.send()
    }
  }
}
