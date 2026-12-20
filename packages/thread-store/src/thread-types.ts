import type { ModelParameters, ReasoningLevel } from '@copse/llm/model-parameters.ts'
import type { CanvasArtefactReference } from './canvas-types.ts'
import type { RemoteAgentLink } from './remote-agent-link.ts'
import type { GithubPrRef } from './github-pr-url.ts'
import type { PrProduction, CommitProduction } from './thread-pr-relations.ts'
import type { HookCard } from './hook-card.ts'
import type {
  ThreadDeferredWorktree,
  ThreadWorktree,
  ThreadWorktreeChoice,
} from './worktree-types.ts'
import type { ThreadProposalDecision } from './thread-proposal.ts'

/** A human answer to an agent-authored, non-blocking review question. */
export interface ReviewerInputAnswer {
  id: string
  text: string
  answeredAt: number
  /** The user message that delivers the answer to the agent. */
  messageId: string
}
import type { ArchiveAttachmentRef, VideoAttachmentRef } from './attachment-refs.ts'
import type { TurnOutcome } from './turn-outcome.ts'
export type { HookCard } from './hook-card.ts'
// Token-usage types are owned by the LLM module (a provider reports usage across
// the contract). Imported for use by the thread types below and re-exported so
// `@shared/types` consumers are unchanged.
import type { ModelUsage, ThreadUsage } from '@copse/llm/wire-types.ts'
import type { ServiceTier } from '@copse/llm/service-tier.ts'
export type { ModelUsage, ThreadUsage } from '@copse/llm/wire-types.ts'
// The subagent session/tool-call record and the context-breakdown shapes are
// owned by the agent module (the loop constructs sessions and reports the
// breakdown); imported for the thread types below and re-exported so
// `@shared/types` consumers are unchanged.
import type {
  AcpContentBlock,
  AgentRunPayload,
  TodoItem,
  ToolCall,
  VisualEvidenceRef,
} from '@copse/agent/wire-types.ts'
export type {
  AcpContentBlock,
  AcpToolCallContent,
  AcpToolCallLocation,
  ToolCall,
  SubagentMessage,
  SubagentSession,
  ContextSegmentKey,
  ContextBreakdownSegment,
  ContextBreakdown,
  VisualEvidenceAsset,
  VisualEvidenceDraft,
  VisualEvidenceRef,
} from '@copse/agent/wire-types.ts'

export type ThreadStatus = 'idle' | 'running' | 'error'

/** Durable attribution for one committed thread-model selection. */
export interface ModelSelectionEvent {
  id: string
  recordedAt: number
  by: 'user' | 'auto'
  from?: string
  to: string
}

// Hook provenance is owned by the hooks platform in `@copse/agent` (decision 10);
// imported for the message types below and re-exported so `@shared/types`
// consumers are unchanged.
import type { QueuedMessageOrigin } from '@copse/agent/hooks/hook-outcome.ts'
export type { QueuedMessageOrigin } from '@copse/agent/hooks/hook-outcome.ts'

/** Provenance for a host-native continuation that started without a human submit. */
export interface MachineMessageOrigin {
  kind: 'machine'
  /** Durable operation that requested the continuation; thread:<sourceId> identifies cross-thread prompts. */
  operationId: string
  /**
   * Main's per-destination cross-thread allowance scope: JSON
   * `[senderThreadId, senderTurnTreeId]`, `null` for a sender run without a user turn.
   */
  crossThreadScope?: string
}

/** Authorship marker persisted on transcript messages. */
export type MessageOrigin = QueuedMessageOrigin | MachineMessageOrigin

/** User message waiting for the current agent run to finish. */
export interface QueuedUserMessage {
  messageId: string
  payload: AgentRunPayload
  createdAt: number
  /**
   * One-use main-process grant for a prompt entered through an authenticated
   * Mobile Companion control session. Renderer state may carry this opaque id,
   * but only main can mint it and it is bound to the exact target and content.
   */
  mobilePromptGrantId?: string
  /**
   * One-use Main-process grant for an exact model-authored subthread prompt.
   * The renderer may carry this id, but cannot mint or broaden its scope.
   */
  threadPromptGrantId?: string
  /**
   * Model selected for this prompt when it was queued. Human-authored queued
   * prompts keep this snapshot so a later footer-model change does not retarget
   * them. Hook-authored prompts omit it and follow the thread selection at drain
   * time until a user picks one in the queued bubble.
   */
  model?: string
  /**
   * Where the message came from (decision 10). Absent = human-authored. A
   * hook-originated message keeps `kind: 'hook'` even after a human edits it
   * (that flips {@link editedByUser} instead), so authorship is never lost.
   */
  origin?: MessageOrigin
  /**
   * True once a human edits a hook-originated message (decision 10). The origin
   * stays `kind: 'hook'`; this records that the text no longer matches the hook's
   * output so the spine stays honest.
   */
  editedByUser?: boolean
  /**
   * **Held** (decisions 5 & 16). When `false`, `drainMessageQueue` skips this
   * item entirely — it never auto-submits at idle; only an explicit human action
   * (release / send-now) dispatches it, starting a fresh turn tree. Absent means
   * a normal auto-draining queued message. Only ever `false` (never `true`) so a
   * "held" item is unrepresentable as auto-dispatching (execution-guidance rule
   * 3). Set when a stale-epoch hook send-now downgrades (decision 16), and — in
   * C3 — when an over-budget hook message arrives.
   */
  autoDispatch?: false
  /** A human requested delivery at this run's next native step boundary. */
  steeringRequested?: string
  /**
   * Emitting turn-tree epoch (decision 16) for hook-originated items. Compared
   * against the thread's current turn tree to detect a stale late output; a
   * stale send-now downgrades to held rather than aborting an unrelated turn.
   */
  epoch?: string
}

export interface ContextTrimRecord {
  at: number
  contextWindow: number
  historyBudget: number
  estimatedTokens: number
}

/** Live context fill snapshot (updated during an agent run). */
export interface ContextSnapshot {
  contextWindow: number
  conversationBudget: number
  conversationTokens: number
  fillRatio: number
  /** Present when the context owner reported this snapshot directly. */
  source?: 'agent-reported'
  /** Cumulative cost reported by the ACP session, in the agent's ISO currency. */
  cost?: { amount: number; currency: string }
  updatedAt: number
}

/** Verdict from the post-turn review subagent for the most recent editing turn. */
export interface ThreadReview {
  status: 'running' | 'done' | 'error' | 'skipped'
  summary: string
  /**
   * Structured signal from the review subagent (`REVIEW_JSON.issuesFound`).
   * Absent on older persisted reviews; when explicitly `false` the renderer
   * collapses the review card by default.
   */
  issuesFound?: boolean
  /**
   * Set when the verdict asked for follow-up work but the turn stopped without
   * acting on it (cancelled, out of review passes, out of auto-continuation
   * budget, or a remediation turn that made no edits) — see `#2506`. Rendered
   * alongside the verdict so a "not done" review never reads as silently
   * ignored.
   */
  followUpNote?: string
}

/**
 * Result of the retired model-comparison harness (two reviewers and a judge
 * comparing their prose). Nothing produces one any more; the type stays so a
 * thread that carries one from before Copse Reviewer still renders its card
 * (hooks-and-feature-packs decision 17: disabling or replacing a pack never
 * breaks history).
 */
export interface ModelComparison {
  status: 'running' | 'done' | 'error'
  /** Model ids used for the two reviews (a, b) and the judge synthesis. */
  models: { a: string; b: string; judge: string }
  /** Verdict text from model A. */
  reviewA: string
  /** Verdict text from model B. */
  reviewB: string
  /** The judge's comparison of the two verdicts. */
  synthesis: string
  /** Human-readable cost estimate for the whole run (e.g. `~$0.04`). */
  cost?: string
  /** Populated when `status === 'error'`. */
  error?: string
}

/**
 * What a review finding could stand on — the app-side projection of
 * `@copse/review`'s evidence union, carried verbatim so the card can quote the
 * command, the reproducer or the cited lines.
 */
export type ReviewFindingEvidence =
  | {
      kind: 'command'
      /** The argv that ran, shell-quoted for display. */
      command: string
      target: 'base' | 'head'
      /** `null` when the process was killed rather than exiting. */
      exitCode: number | null
      /** Capped, secret-scrubbed tail of the output. */
      excerpt: string
    }
  | { kind: 'reproducer'; testPath: string; failsOnHead: boolean; passesOnBase: boolean }
  | { kind: 'citation'; path: string; startLine: number; endLine: number }

/**
 * One finding as the findings card shows it: `@copse/review`'s `Finding`
 * flattened for rendering, plus the source lines it is anchored to and whether
 * the user has dismissed it. The `id` is the reviewer's content-derived
 * identity, which is what a persisted dismissal is keyed by, so a finding stays
 * dismissed across pushes as long as the anchored source and the claim hold.
 */
export interface ReviewFindingRecord {
  id: string
  path: string
  startLine?: number
  endLine?: number
  /** One sentence, falsifiable. */
  claim: string
  /** A class from the reviewer's B4 list (`build`, `type`, `test`, `contract`, …). */
  class: string
  severity: 'low' | 'medium' | 'high' | 'critical'
  confidence: 'low' | 'medium' | 'high'
  verdict: { status: 'confirmed' | 'refuted' | 'unverified'; reason: string }
  /** Reviewer labels: `stage0`, or `model (lens)`. */
  raisedBy: string[]
  corroboratedBy: string[]
  challengedBy: string[]
  evidence: ReviewFindingEvidence[]
  /** The lines the anchor covers on head, when the file could be read. */
  anchoredText?: string
  /** Set when the user dismissed this finding (persisted in the knowledge store). */
  dismissed?: boolean
}

/** One reviewer turn (a model under a lens), as the card lists them. */
export interface ReviewReportReviewer {
  model: string
  lens: string
  /** The headless contract's turn outcome. */
  outcome: 'completed' | 'failed' | 'cancelled' | 'awaiting_approval' | 'awaiting_input'
  candidates: number
  summary: string
  error?: string
}

/**
 * The Copse Reviewer report for a thread, as produced by a "Review" gesture
 * (the Changes view, the follow-up bubble or the `review_changes` tool).
 * Replaces the model comparison as the thread's trailing card: findings, not
 * prose — each one addressable, evidenced and dismissible.
 */
export interface ThreadReviewReport {
  status: 'running' | 'done' | 'error'
  /** When the run started (ms since epoch). */
  startedAt: number
  /**
   * Who asked for the run: `user` for the Review button or the "Review changes"
   * bubble, `agent` for the model's own `review_changes` call (which already
   * reads the result as its tool result). A completed `user` run is handed to
   * the model with the next prompt (#2519). Absent on reports from before it
   * was recorded, which are never handed on.
   */
  initiator?: 'user' | 'agent'
  /** The reviewer model, and the challenger/reproducer model when verification ran. */
  models: { reviewer: string; challenger: string | null }
  lenses: string[]
  /** What the head was reviewed against. */
  baseRef: string
  headCommit: string | null
  dirtyWorkingTree: boolean
  /**
   * Whether anything from the repository was executed, behind which boundary,
   * and why not when it was not. A review without execution is read-only:
   * Stage 0 did not run and the reviewer had no `run_command`.
   */
  execution: { backend: string; strength: string; executed: boolean; reason: string }
  /** Stage 0's per-check verdicts on head. */
  checks: { kind: string; verdict: string }[]
  /** Why some or all of Stage 0 did not run. */
  notChecked: string[]
  /** Ranked and capped; `appendix` counts the rest. */
  findings: ReviewFindingRecord[]
  appendix: number
  /** Candidates the challenger refuted; never surfaced, counted so the card can say so. */
  refuted: number
  reviewers: ReviewReportReviewer[]
  verification: {
    attempted: number
    confirmed: number
    refuted: number
    survived: number
    undetermined: number
    skipped: number
  } | null
  durationMs: number
  /** Human-readable cost estimate for the whole run (e.g. `~$0.04`). */
  cost?: string
  /** A completed run with a caveat worth one line, e.g. no changes against the base. */
  note?: string
  /** Populated when `status === 'error'`. */
  error?: string
}

/** Which parent message a side chat branched from. */
export interface SideChatLink {
  parentThreadId: string
  /**
   * The parent message the side chat branched from. The side chat's agent
   * history is seeded from the parent transcript up to and including it, once,
   * at creation; the parent never sees the side chat.
   */
  anchorMessageId: string
}

/** Marks a thread started as a follow-up to another; the parent stays readable to it. */
export interface FollowUpLink {
  parentThreadId: string
}

/** One non-PR reference recorded for the Context panel. */
export interface ThreadLink {
  kind: 'url' | 'thread'
  /** Normalized URL for `url`; thread id for `thread`. */
  target: string
}

/** A coding tool whose saved sessions Copse can import as threads. */
export type ExternalSessionSource = 'claude-code' | 'codex'

/** Provenance of a thread imported from {@link ExternalSessionSource}. */
export interface ImportedSessionLink {
  source: ExternalSessionSource
  /**
   * One-way key of the source session, so the same session is not imported
   * twice. Never the raw session id, which stays in the private ACP binding.
   */
  key: string
  importedAt: number
  /**
   * The thread was linked to the user's own session file, which its turns then
   * add to (Codex has no per-thread home that keeps its sign-in). Absent when
   * the thread only holds a copy of the transcript, or of the file.
   */
  sharesOriginal?: true
}

export interface Thread {
  id: string
  title: string
  /** Absent means Copse manages the external agent's execution. */
  executionMode?: 'agent'
  /**
   * How many times auto-naming has written {@link title}. Absent means the title
   * is nobody's but the user's — either the untouched `New Thread` default or a
   * manual rename — so auto-naming must leave it alone. Present means the title
   * is ours to refine as the thread grows, up to a small fixed number of passes.
   */
  autoTitleCount?: number
  status: ThreadStatus
  /** A run confirmed absent after reopening Copse. Cleared when another run starts. */
  interruptedTurnAt?: number
  messages: Message[]
  /**
   * `false` means this thread's transcript has not been read off disk yet, so an
   * empty `messages` says nothing about whether the thread has any.
   *
   * Load-bearing, not cosmetic. `isBlankThread` treats an empty transcript as
   * "new, unused thread", `pruneBlankThreads` drops those from the store, and
   * the autosave reconciler then deletes anything that left — so without this
   * flag a metadata-only load would delete a project's entire history on its
   * first launch. `undefined` means "loaded" (threads built in memory, and the
   * demo API's whole threads).
   *
   * Never persisted: both `metaOf` implementations strip it before writing.
   */
  messagesLoaded?: boolean
  /**
   * A committed plan (including an ended plan) makes this a used task even with
   * no messages or composer draft. Derived from the spine on load and set after
   * a successful plan save. Session-only; never persisted in meta.json.
   */
  hasSavedPlan?: boolean
  /**
   * GitHub PRs linked from this thread, cached on its metadata.
   *
   * Derived from PR links in message text plus {@link remoteAgentLink} — that
   * is, from exactly the transcript a metadata-only load does not read. Caching
   * the scrape's result here is what lets the sidebar draw its PR chip without
   * the transcript, and it is refreshed whenever the transcript is in memory
   * (on append, and on hydration).
   */
  prRefs?: GithubPrRef[]
  /**
   * Set when this thread is a side chat: a hidden, anchored conversation branched
   * from a message of another thread. Side chats are ordinary threads on disk
   * (own model, own usage, archivable); this link is all that marks them.
   */
  sideChat?: SideChatLink
  /**
   * Set when the user started this thread as a follow-up to another. The parent
   * transcript is readable by this thread's agent without a consent prompt; the
   * link is fixed at creation and never grants access beyond that one thread.
   */
  followUpOf?: FollowUpLink
  /**
   * Non-PR links this thread has mentioned (web pages and other Copse threads),
   * cached on metadata like {@link prRefs} so the index can answer "which threads
   * link here" without reading transcripts. Append-only. Absent means unscanned.
   */
  links?: ThreadLink[]
  /** Successful native PR-create results; mentions and legacy links cannot populate this. */
  prProductions?: PrProduction[]
  /** Exact successful git_commit object identities, independent of attribution preference. */
  commitProductions?: CommitProduction[]
  usage: ThreadUsage
  /** Populated when history compaction runs during an agent turn (also in JSONL export). */
  contextTrims?: ContextTrimRecord[]
  /** Latest context fill estimate while the agent is running (or after the last run). */
  contextSnapshot?: ContextSnapshot
  /** Structured task plan for multi-step agent work (updated via update_todos). */
  todos?: TodoItem[]
  /**
   * A two-model comparison from before Copse Reviewer replaced the harness.
   * Never written any more; kept so old threads still render their card.
   */
  comparison?: ModelComparison
  /** Legacy trailing report; new reviews are anchored to their assistant message. */
  reviewReport?: ThreadReviewReport
  /** Persisted parent/explore goal; set on the first user message in the thread. */
  workingBrief?: string
  /** Git branch this thread was started on; set on first message and persisted. */
  gitBranch?: string
  /** Validated linked checkout owned by this thread; absence means shared mode. */
  worktree?: ThreadWorktree
  /** Checkout decision captured once when the thread sends its first message. */
  worktreeChoice?: ThreadWorktreeChoice
  /**
   * Isolation decided but allocation deferred to the first write. Pending only
   * while `worktree` is absent; kept afterwards as a record of how it started.
   */
  deferredWorktree?: ThreadDeferredWorktree
  /**
   * Durable link to the cloud-agent run + PR this thread launched (issue #690).
   * Recorded by the remote-agent clients at launch and completion, not the
   * renderer; the per-project `agent-pr-index.jsonl` is derived from it.
   */
  remoteAgentLink?: RemoteAgentLink
  /** Recent Cursor agent IDs launched for this thread, recorded only by main. */
  cursorAgentIds?: string[]
  /**
   * Set when this thread was imported from another coding tool's saved session
   * (a Claude Code or Codex CLI transcript). Recorded only by main. The earlier
   * messages and tool calls ran outside Copse, without its sandbox or approvals.
   */
  importedSession?: ImportedSessionLink
  /** Prompts submitted while the agent is running; drained FIFO when idle. */
  pendingMessages?: QueuedUserMessage[]
  /**
   * Epoch (turn-tree id) of the current, human-initiated turn tree (decision
   * 16). Set when a human submission / release / send-now starts a fresh turn
   * tree; an async hook's `queueMessage` output carries the epoch of the turn it
   * was emitted from, and an epoch that no longer matches this is **stale** — its
   * send-now downgrades to a held queued message instead of aborting an unrelated
   * turn. The authoritative turn-tree ledger is C3; C2 tracks the current epoch
   * so the staleness check (decision 16) has a reference point.
   */
  currentEpoch?: string
  /**
   * Machine-initiated new turns already spent in the current turn tree (decision
   * 5, C3). Counts queue-drain continuations (hook send-now, stop / subagent
   * follow-ups) as they auto-dispatch; when it reaches the cap
   * (`DEFAULT_CONTINUATION_BUDGET`), `drainMessageQueue` flips a further
   * machine-originated message to **held** instead of auto-submitting. Reset to 0
   * when a human action (typed prompt / release) starts a fresh turn tree. The
   * run seeds the main-process ledger with this so its in-run tighteners (ACP
   * unfinished-turn recovery / closeout / pre-review / remediation) share one
   * counter per turn tree.
   */
  continuationUsed?: number
  /** Legacy unscoped incoming prompts dispatched in the destination turn tree. */
  crossThreadPromptsUsed?: number
  /** Dispatched prompts by sender/user-turn scope; destination human turns do not reset it. */
  crossThreadPromptCounts?: Record<string, number>
  /** True while a queued message is being edited; suspends FIFO draining. */
  queuePaused?: boolean
  /** Unsubmitted composer text; keeps blank threads visible across switches. */
  draftPrompt?: string
  /** Latest agent completion that happened while this thread was not selected. */
  unreadAt?: number
  /** Per-thread model override; absent means "use the global default". */
  model?: string
  /** Ordered picker/automatic model changes, mirrored in the thread spine. */
  modelSelections?: ModelSelectionEvent[]
  /**
   * The concrete model a turn's `model` selector expanded to (e.g.
   * `auto:…` → `gpt-5.6-terra`). Recorded at resolution time so it survives a
   * turn that fails before any usage, unlike the live `byModel` usage map.
   * Absent on threads written before this was captured.
   */
  resolvedModel?: string
  /** Ephemeral native-loop nonce; stale persisted values cannot authorize delivery. */
  nativeSteeringRunId?: string
  /**
   * Per-chat reasoning dial, set from the composer footer. Overrides the level
   * saved against the model in Settings for this chat's turns only, so "this
   * one's hard, think harder" does not permanently re-tune the model. Absent
   * means the model's own saved level applies.
   */
  reasoning?: ReasoningLevel
  /**
   * Named agent profile this chat was started from or switched to
   * (`src/shared/agent-profiles.ts`). Its instructions join every turn; its
   * model and effort were copied onto {@link model} and {@link reasoning} when
   * it was chosen. A deleted profile leaves the id behind with no effect.
   */
  profileId?: string
  /**
   * Answers to the {@link ThreadProposal}s the agent offered in this thread —
   * one row per proposal, keyed by the offering tool call's id (see
   * `thread-proposal.ts`). Absent means every offer in the transcript is still
   * a standing offer, which is the resting state, not a pending prompt.
   *
   * Kept on the *offering* thread rather than derived from whether a started
   * thread still exists: deleting the thread a proposal created must not put
   * the card back to "start this?", and a dismissal has no thread to derive it
   * from at all.
   */
  threadProposals?: ThreadProposalDecision[]
  /** Answers keyed by the saved request tool call in this thread's transcript. */
  reviewerInputAnswers?: ReviewerInputAnswer[]
  /** Provenance for a thread the user started from a model-authored proposal. */
  proposedBy?: {
    /** Thread whose transcript carries the offering `propose_thread` call. */
    threadId: string
    /** {@link ThreadProposal.id} — the offering tool call. */
    proposalId: string
  }
  /** Provenance for a task created by a project automation schedule. */
  automation?: {
    scheduleId: string
    scheduleName: string
    triggeredAt: number
    /**
     * Set when the renderer could not start this run, leaving its prompt as an
     * unsent draft. Such a run no longer blocks the schedule's next trigger.
     */
    startFailedAt?: number
    /**
     * Why this run failed to start or ended in error, as the renderer observed it.
     * `code` is an `AutomationFailureCode`; kept a string here because this package
     * does not own that vocabulary, and validated by readers.
     */
    failure?: { code: string; message: string; at: number }
  }
  /**
   * Videos the user has attached to this thread, in the order they were sent.
   *
   * Recorded on send (not on chip creation), so a video attached and then
   * removed before sending never counts. Two things read it: `video_frames` is
   * only offered to the model on threads that have one, and the paths are
   * restated in the tool's description every turn — the reference block in the
   * user's message is the only other place they appear, and history trimming
   * can drop it out from under a long conversation.
   */
  videos?: VideoAttachmentRef[]
  /**
   * Archives (zips) the user has attached to this thread, in the order they
   * were sent. Read the same two ways `videos` is: `read_archive` is only
   * offered on threads that have one, and the paths are restated in the tool's
   * description every turn so trimming cannot lose them.
   */
  archives?: ArchiveAttachmentRef[]
  /**
   * When set, the thread is archived: hidden from the sidebar and `@`-thread
   * catalog, but kept on disk under `~/.copse/workspace/<projectId>/<id>/`.
   * Soft-hide (not a delete) — restore is a later UI concern.
   */
  archivedAt?: number
  /**
   * When a human last prompted this thread — the sidebar's default sort key.
   *
   * Metadata rather than something read off the transcript, for the same reason
   * {@link prRefs} is: the sidebar loads threads metadata-only, so a key derived
   * from `messages` would be unavailable for exactly the threads it has to
   * order. Set as each human prompt lands; absent on threads written before this
   * existed, which fall back to `createdAt` until their transcript is next read
   * (see `lastHumanPromptAt`).
   *
   * Only human prompts count — a hook or machine continuation carries a
   * {@link MessageOrigin} and does not move the thread up the sidebar, so an
   * overnight automation cannot reorder the list under the user. Agent activity
   * on an unselected thread is surfaced by {@link unreadAt} instead.
   */
  lastPromptAt?: number
  /** Last turn completion; metadata-only edits must not advance Activity history. */
  lastSettledAt?: number
  createdAt: number
  updatedAt: number
}

/**
 * How a fork's provider-format history was seeded from the thread it branched
 * off (`threads:fork`). `copied` is the source sidecar verbatim — the
 * highest-fidelity result. `rebuilt` was reconstructed from the copied
 * transcript slice, which cannot carry content that only existed in the run
 * payload (the fenced blocks inlined for `@`-file / `@`-thread / shell chips).
 * `empty` means the source had neither recorded provider history nor a visible
 * transcript that could be rebuilt.
 */
export interface ForkedHistoryResult {
  source: 'copied' | 'rebuilt' | 'empty'
  messageCount: number
  /**
   * The fork as Main stored it. Its messages are Main's canonical copies, which
   * can differ from a live window's optimistic chip-bearing prompt bubbles, so
   * the window inserts this thread rather than the one it sent.
   */
  thread?: Thread
}

/**
 * One line of a project's `catalog.jsonl` — a cheap, rebuildable index of its
 * threads used for cross-thread lookup (the `@`-thread picker) without folding
 * every thread. `path` is the thread id (its directory name under the project).
 */
export interface ThreadCatalogEntry {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  digest: string
  path: string
  /**
   * Copy of the thread meta's {@link Thread.prRefs}, so "find the thread that
   * opened #2262" is answerable from the index alone. Required, not optional:
   * a line without it is a pre-`prRefs` catalog, and dropping such lines on read
   * is what makes the whole file rebuild itself (see `readCatalog`). `[]` means
   * "indexed, no PRs" — the same convention `backfillThreadPrRefs` uses on meta.
   */
  prRefs: GithubPrRef[]
}

/**
 * A catalog entry with its absolute `events.jsonl` path resolved at read time
 * (never persisted — the on-disk catalog stays portable). Returned by the
 * `threads:catalog` IPC and consumed by the `@`-thread picker + steering preamble.
 */
export interface ThreadCatalogHit extends ThreadCatalogEntry {
  spinePath: string
}

/**
 * A display-only attachment chip shown in a user message's transcript. The agent
 * receives the expanded fenced blocks in its run payload, not these — so this is
 * purely how the sent message renders. Positional `paste`/`thread` attachments
 * lead the array and map, in order, to U+FFFC (object-replacement) placeholders
 * in the message `content`; remaining attachments render in a trailing row.
 */
export interface TranscriptAttachment {
  kind: 'paste' | 'file' | 'thread' | 'shell' | 'video' | 'archive'
  label: string
  /** The composer placed this paste/thread chip at an exact text position. */
  placement?: 'inline'
  /**
   * Main verified that this paste snapshot is represented by its exact
   * generated block in canonical protected prompt content. Display-only;
   * renderer IPC cannot set it.
   */
  projection?: 'canonical-block' | 'canonical-thread-label'
  /**
   * Exact text snapshot represented by a text-like chip. Persisted out-of-line
   * in the thread store so the sent attachment remains inspectable even when a
   * workspace file later changes. Absent for non-text and legacy attachments.
   */
  content?: string
  /**
   * Where the attached file lives, for the chips that can act on it. Set by
   * `video` (the chip plays the recording in a preview modal) and `archive`
   * (the path is what the agent unpacks) — in both cases the label alone, a
   * bare filename, cannot find the file again after a reload. Absent for every
   * other kind, which are display-only.
   */
  path?: string
}

export interface Message {
  id: string
  role: 'user' | 'assistant' | 'error'
  content: string // accumulated text (appended during streaming)
  /** Main accepted `content` as the exact validated bytes before dispatch policy. */
  promptRepresentation?: 'canonical-provider'
  /** Display-only attachment chips for user messages (see {@link TranscriptAttachment}). */
  attachments?: TranscriptAttachment[]
  /**
   * Accumulated reasoning / "thinking" text streamed before the answer, shown in
   * a collapsible disclosure. Never sent back upstream as conversation history.
   */
  reasoning?: string
  /** Non-text ACP assistant content, kept out of the Markdown body. */
  contentBlocks?: AcpContentBlock[]
  /** Non-text ACP thought content, rendered inside the reasoning disclosure. */
  reasoningBlocks?: AcpContentBlock[]
  /** Pasted image attachments as data URLs (user messages only). */
  images?: string[]
  toolCalls: ToolCall[]
  /** Canvas previews presented with this answer without fabricating tool calls. */
  canvasArtefacts?: CanvasArtefactReference[]
  /** Explicit, durable visual proof selected by the assistant for this response. */
  visualEvidence?: VisualEvidenceRef[]
  /** Small-model rollup label for this message's batch of shell commands. */
  commandSummary?: string
  /**
   * Small-model polish for the turn's tool rollup (`.tool-card-rollup`). The
   * deterministic canned label shows immediately; this replaces it when ready
   * and never blocks delivery.
   */
  toolSummary?: string
  /**
   * Small-model polish for the *run* this message anchors — the rollup that
   * spans this message and the tool-only assistant messages that follow it.
   * Only ever set on a run's anchor, and only once the run spans more than one
   * message; {@link Message.toolSummary} stays this message's own label and is
   * shown as its step heading inside the run.
   */
  runSummary?: string
  /**
   * Primary-chat model that produced this assistant message — the concrete
   * route actually run, after a dynamic selector (`auto:…`) was expanded.
   * Surfaced in the transcript only when the thread used more than one primary
   * model — subagent models live on {@link SubagentSession.model}.
   */
  model?: string
  /**
   * The model the user asked for for this turn — the picker/requested
   * selection, which may be a dynamic selector (`auto:…`) rather than a
   * concrete route. The resolved route the turn actually ran on lives on
   * {@link Message.model}. Absent on messages written before this was captured.
   */
  requestedModel?: string
  /**
   * Generation parameters this turn actually ran with — resolved, not
   * configured: the model's saved values after sanitizing for what it accepts,
   * with a per-chat dial applied over them and a cheap role's ceiling applied
   * under them. Recorded because the configuration is mutable and the resolved
   * value can differ from it, so without this a transcript re-reads as though
   * every past turn ran at whatever Settings says today. Absent when the turn
   * sent no parameters at all, which is the common case.
   */
  parameters?: ModelParameters
  /** Structured terminal state for diagnostics and portable thread exports. */
  turnOutcome?: TurnOutcome
  /**
   * Post-turn review verdict for the editing turn this message concluded. Set on
   * the turn's final assistant message so the review joins the transcript inline
   * (in position, one per reviewed turn) rather than as a single trailing card.
   */
  review?: ThreadReview
  /** Copse Reviewer findings for the turn this message concluded. */
  reviewReport?: ThreadReviewReport
  /**
   * Provenance when this turn was started without a human submit. The
   * message role stays `user` for the LLM; `origin` lives purely in the data
   * model so the transcript can mark a hook-originated turn (a hook send-now /
   * `stop`-follow-up that dispatched). Carried through the spine so the marker
   * survives a reload (history stays honest about authorship). `editedByUser`
   * flips `true` once a human edits a hook-queued message before it dispatches.
   */
  origin?: MessageOrigin
  editedByUser?: boolean
  /**
   * Repository state this prompt started from (user messages only), captured at
   * send time. `startingCommit` is the HEAD SHA the turn began on; `dirty`
   * records whether the working tree had uncommitted changes at that moment.
   * Best-effort: absent outside a git repo, or for messages sent through a path
   * that doesn't capture it (e.g. resend).
   */
  startingCommit?: string
  dirty?: boolean
  /**
   * Hook cards (executions / deny-ask decisions / halts) that fired during this
   * message's turn (decision 10). **Display-only and derived** — populated at
   * fold time from the thread's always-on spine `hook_run` records (decision 6)
   * and appended live from the `hook_run` stream chunk. Never persisted via the
   * message explode path: the spine's `hook_run` lines are the single source of
   * truth, so this resolves purely from spine data (decision 17), never from live
   * hook registration.
   */
  hookCards?: HookCard[]
  createdAt: number
}

export interface UsageDelta extends ModelUsage {
  model: string
  /** Folds in subagent sessions' usage; see `ThreadUsage.subagentInputTokens`. */
  subagentUsage?: boolean
  requestedServiceTier?: ServiceTier
  responseServiceTier?: ServiceTier
}

/**
 * A thread-store directory under `~/.copse/workspace/<id>/` that has no matching
 * project entry in config — threads that would otherwise be invisible. Surfaced
 * so they can be re-attached to a folder rather than recovered by hand (#997).
 */
export interface OrphanProjectStore {
  /** The store directory id (also the project id it would re-attach under). */
  id: string
  /** How many thread directories the store holds. */
  threadCount: number
  /**
   * Up to a few recent thread titles from the store catalog, newest first.
   * Empty when the catalog has no usable titles yet.
   */
  sampleTitles: string[]
  /** Newest catalog `updatedAt` in the store, or null when unknown. */
  updatedAt: number | null
}
