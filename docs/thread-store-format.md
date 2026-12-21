# Thread store on-disk format (v1)

Filesystem-native chat store introduced in [#644](https://github.com/copse-dev/agent-pane/issues/644).
Each thread is a self-contained directory, so a past conversation can be
explored with the ordinary read tools (`read_file`, `list_dir`, `search_code`,
`explore`). This format is a **stable-ish contract**: the `@`-thread steering
preamble ([`build-text-with-attachments.ts`](../packages/agent/src/build-text-with-attachments.ts))
describes it to the agent, so changing the layout means updating that preamble.

The implementation lives in [`@copse/thread-store`](../packages/thread-store/README.md).
The app's `src/main/services/thread-store.ts` is a compatibility re-export that
installs the profile and tracing environment first.

The native `search_project_context` / `read_project_context` tools provide bounded,
project-scoped reads over message/tool evidence and enabled OKF memories. They preserve
conversation-read consent and do not index private provider/session files. See the
[retrieval prototype](spikes/project-context-retrieval.md) for limits and remaining work.

ACP tool results recovered after the caller detaches use a `decision` line with
`kind: "bridge-result"`, `source: "acp-native-bridge"`, and the host-owned
`bridgeExecutionId`. Its ordinary private decision detail blob contains
`{ result: string }`; `classified` is the audit verdict, not an authorization.
The blob is written before a continuation is requested. A stale or exhausted
continuation leaves the saved result available for inspection.

## Location

Native human steering records metadata-only `accepted`, `applied`, and `held`
receipts in a thread-local `user-steering.jsonl`. Each receipt names the message,
primary run, human epoch and timestamp; text stays in the transcript/provider
history. `applied` follows an awaited history checkpoint and durable queue removal,
and means saved context rather than proof of model attention. Main removes the
held entry without a connected window; later autosaves cannot restore an applied
entry. Receipts survive full thread saves and never schedule work. A crash before
queue removal can leave an ambiguous accepted note held for explicit inspection;
the same message ID cannot be injected again. See [delivery and restart limits](plans/native-parent-steering.md).

```
~/.copse/workspace/<projectId>/
```

- Override the root with the `COPSE_WORKSPACE_DIR` env var (used by unit tests
  and the e2e harness so runs never touch a developer's real store).
- Mounted **read-only** into the agent's file tools: reads resolve through
  `resolveReadablePath` ([`workspace.ts`](../src/main/services/workspace.ts));
  writes stay workspace-only (`resolveWorkspacePath` + `assertWorkspaceWriteTarget`),
  so every write tool rejects the store by construction.

## Rebuildable SQLite projection

Metadata-only project loads and PR/thread/commit relationships use a per-project
SQLite projection. It stores no conversation bodies. `meta.json`, `events.jsonl`,
and referenced content files remain authoritative. Native writes persist pending
thread IDs before changing a source file, then repair those rows after the queued
operation. A restart repairs pending rows before queries. Missing, incompatible,
copied-to-another-project, and corrupt indexes rebuild from files. The existing
decoded metadata LRU remains above SQLite for fast project switches.

SQLite may create `-wal`, `-shm`, or `-journal` sidecars beside the index. All are
disposable and guarded by the same store path/symlink rules. The cache assumes one
process writes the store through its API. After manual edits or an external
restore, stop the app and remove the index and its sidecars to force a rebuild.
The spike does not add an external-file watcher or migrate `catalog.jsonl` and the
legacy agent-link index. See [the SQLite spike report](spikes/thread-sqlite-index.md).

Sidebar request search has a separate disposable `.thread-prompt-index.sqlite`
projection (and SQLite sidecars). A dedicated worker warms it after opening a project
and reconciles it after native writes. It stores only NFC-normalized, case-folded human
prompt text, with spine file signatures and per-prompt content hashes for incremental
reuse. Search returns thread IDs rather than loading transcripts or tool/blob content.
Queries reconcile source signatures before matching; edits, truncation, archive/restore,
and deletion replace/remove affected rows. A missing/incompatible/corrupt database
rebuilds from thread files. It uses the same store containment and symlink rules.
Source files remain authoritative; deleting this cache is safe.

## Layout

```
~/.copse/workspace/<projectId>/
  catalog.jsonl                      # 1 line/thread index (rebuildable): {id, title,
                                     #   createdAt, updatedAt, digest, path}
  agent-pr-index-v2.jsonl            # rebuildable legacy agent/PR links; all matching threads
  .thread-index.sqlite              # disposable metadata / PR / commit projection
  .thread-prompt-index.sqlite       # disposable human-prompt search projection (worker-owned)
  stream-stats.jsonl                 # append-only stream-cut eval records
  reasoning-checkpoints.jsonl        # append-only reasoning checkpoint records
  tasks/<taskId>/                    # supervised background tasks (#1081); not a thread
    meta.json                        # mutable task record (state, trigger, handler input, permissions)
    audit.jsonl                      # append-only lifecycle transitions
  task-history/<taskId>.json         # compact terminal-task support summary; no permissions
  event-inbox/<sha256>.json          # internal event admission/recovery receipts (not startup-wired)
  terminal-history                   # shared bash/zsh HISTFILE for this project's interactive
                                     #   Shells-tab PTYs (#2433); fish remains shell-managed
  <threadId>/
    meta.json                        # mutable thread metadata (everything except messages)
                                     # crossThreadPromptCounts: counts per sender/user-turn scope,
                                     # JSON-encoded [senderThreadId, senderTurnTreeId] keys
                                     # (turn tree null for a sender run without one); absent means zero
                                     # crossThreadPromptsUsed: legacy unscoped incoming count
    events.jsonl                     # append-only spine: message + hook/audit + plan lines
    agent-history.json               # provider-format LLM resume snapshot (issue #993)
    openai-agent-session.json        # private hosted session, pending input, terminal result + Git import checkpoint
    blobs/openai-git/                # bounded source/return Git bundles and result manifest
    acp-session.json                 # private external ACP session binding (optional)
    acp-agent-config/<agentId>/      # the agent's thread-scoped config dir (CLAUDE_CONFIG_DIR);
                                     #   an imported Claude Code session's copy lives under projects/
    history-edit-transaction.json    # pending edit rollback journal (temporary, private)
    history-edit-undo.json           # previous transcript/history for one-step Undo (optional, private)
    writer.lease.<epoch>             # which process may advance this thread's turn (optional, private)
    ssh-host-sync.json               # SSH host threads: the events both copies last shared
                                     #   (hash, length, prompts the host refused); not history
    ssh-host-turn.json               # SSH host threads: the turn this app gave the host (host id,
                                     #   start, models) until its copy back; read at launch
    messages/<messageId>.md          # OKF: verbatim message content (frontmatter + body)
    messages/<messageId>.reasoning.md  # OKF: thinking text (optional)
    messages/~rev-<sha256>.md        # an already-saved message's replacement prose; its reasoning,
                                     #   rich blocks, images and attachment snapshots likewise get
                                     #   `~rev-<sha256>` names, so a failed spine write leaves the
                                     #   previous files intact (see "re-finalized" below for when
                                     #   superseded ones are removed)
    blobs/<messageId>.tool-<n>/<hash>.result.txt       # immutable tool result
    blobs/<messageId>.tool-<n>/<hash>.args.json        # oversized tool args
    blobs/<messageId>.tool-<n>/<hash>.acp-content.json # ACP display content (optional)
    blobs/<messageId>.tool-<n>/<hash>.img-<k>.dataurl   # returned tool image (optional)
    blobs/decision-<id>.detail.json  # optional decision extras (e.g. YOLO commands)
    blobs/<messageId>-img-<n>.dataurl  # decoded image data URL
    blobs/evidence/<sha256>.dataurl    # published visual-evidence PNG data URL (deduped)
    blobs/<hookRunId>.stdout.txt     # raw hook stdout (command hooks)
    blobs/<hookRunId>.stderr.txt     # raw hook stderr (command hooks)
    blobs/<hookRunId>.payload.json   # what the hook was handed (stdin / dispatch payload)
    blobs/<hookRunId>.outcome.json   # full text of a function hook's applied outcome
    blobs/toolset-<hash>.json        # content-addressed toolset fingerprint (deduped)
    plans/<planId>/                  # Plan Mode artifacts (issue #1080); optional
      meta.json                      # plan identity, status, current revision
      revision-<n>.md                # versioned plan body (markdown)
      comments.json                  # inline comments on revisions
      approval.json                  # present after approve (revision + profile + hash)
    subagents/<subagentId>/          # nested subagent session, same structure recursively
    subagents/~rev-<sha256>/         # an already-saved message's replacement subagent session
```

- **`tasks/<taskId>/`** holds operational supervisor records for delayed / long-lived
  work ([#1081](https://github.com/copse-dev/agent-pane/issues/1081);
  [`background-supervisor.md`](plans/background-supervisor.md)). These are **not**
  transcript spine lines (#1068): active-task narrative stays in the thread; the
  supervisor store is queue/state/handle telemetry. Schema:
  [`task-schema.ts`](../src/shared/supervisor/task-schema.ts) /
  [`copse-supervisor-task.schema.json`](../schemas/copse-supervisor-task.schema.json).
  Terminal tasks older than the retention window move to `task-history/` before startup
  reconciliation; these summaries retain ownership/outcome/timestamps but omit permission
  snapshots and detailed audit transitions. Consumers may persist bounded, schema-decoded
  `handlerInput` in the task record so a wait can survive restart without inventing a second
  registry; `contentHash` binds input that will later authorize tool use or a continuation.
  The reserved directory name `tasks` must not be used as a thread id (thread ids are
  UUIDs). The task store and main-process supervisor are implemented; external
  processes such as container runs can be tracked without automatically replaying them.

- **`event-inbox/`** holds the internal event-automation admission and recovery
  receipts. The inbox is not installed by app startup and adds no event-triggered
  model execution. Evidence and disposition share one atomic receipt; retained
  identities prevent duplicate dispatch across recovery. See the
  [inbox contract](plans/event-automation-inbox.md) for limits and host obligations.
  Container review records instead live under `~/.copse/runtimes/<runtimeId>/`,
  outside the project thread tree; see [container execution](plans/thread-in-container.md).

- **`events.jsonl`** is the linear history — one JSON line per finalized message
  (plus interleaved `hook_run`, `decision`, legacy `permission_decision`,
  `machine_continuation`, `context_compaction`, and Plan Mode `plan` lifecycle lines, below), oldest first. It is
  the source of ordering and structure; prose and large/opaque content live in
  referenced files (`messages/*.md`, `blobs/*`) so a draft keystroke rewrites
  one tiny file, not the whole thread.
  Ordinary new messages, hook runs, decisions, continuations, and model-selection
  events are physical appends. Writers inspect at most the final byte to repair a
  legacy file without a trailing newline; they do not read or rewrite prior
  lines. Re-finalizing an existing message id deliberately replaces that line in
  place, and a whole-thread save rebuilds message lines while preserving unknown
  and non-message lines verbatim. Those bounded replacement/compaction paths are
  the exceptions to physical append-only operation.
- **`stream-stats.jsonl` and `reasoning-checkpoints.jsonl`** are project-level
  physical append logs. Each new record inspects at most the previous final byte
  for legacy newline repair and appends one JSON line; ordinary recording never
  rewrites the existing file.
- **`catalog.jsonl` and `meta.json`** are mutable indexes/snapshots, not append
  logs. They may be atomically replaced after a thread metadata change and can
  be rebuilt from thread directories where documented.
- **`messages/*.md`** are [OKF](../packages/thread-store/src/okf-message.ts) files: a
  leading `---` YAML frontmatter fence (`type`, `role`, `id`, `createdAt`,
  `threadId`) then the **verbatim** content body. Only a _leading_ fence is
  treated as frontmatter, so bodies that contain `---` or YAML-shaped code
  round-trip byte-for-byte.
- **`meta.json`** holds no message bodies — just the mutable fields (title,
  status, usage, todos, review, workingBrief, gitBranch, pendingMessages,
  queuePaused, draftPrompt, model, timestamps, contextTrims, contextSnapshot,
  `threadProposals` / `proposedBy` (answers to model-proposed threads and the
  offer a thread was started from — see
  [`proposed-threads.md`](proposed-threads.md)), optional `archivedAt`, and the
  legacy thread-level `reviewReport` used by reports written before per-turn
  anchoring. New Copse Reviewer reports live on their owning message spine line.
  Project navigation flushes the outgoing composer's text into its owning thread
  before taking the metadata/cache snapshot, and again at the live handoff if the
  destination took time to load. This preserves edits made inside the normal
  draft debounce window without submitting the draft or rewriting its transcript.
  When `archivedAt` is set the thread is soft-hidden
  from the sidebar and dropped from `catalog.jsonl`, but the directory remains.
  Archiving also removes the thread's dedicated worktree after checking for
  modified, untracked, and ignored content. Such content requires an explicit
  discard confirmation; cancellation keeps the chat and checkout. The branch
  is retained, and `worktree.retiredAt` records that the checkout can be rebuilt.
  Shared project checkouts are never removed by archiving.
  The whole `worktree` value is main-owned: renderer `threads:create` and
  `threads:update-meta` payloads cannot allocate, replace or clear it. This keeps
  delayed completion snapshots and autosaves from reviving a checkout after
  cleanup. Native allocation, rename, restore, adoption and explicit clearing
  still write through the trusted store API. No on-disk field is added.
  Passive native Git and filesystem reads, file-watch registration, owner-scoped
  file-link resolution, automatic app-capability detection, app history polling
  and automatic follow-up suggestions do not invoke that restoring execution
  lifecycle. They report unavailable/false/empty for a released checkout without
  falling back to the shared project. The file tree gives recovery guidance
  rather than representing an unavailable checkout as an empty live folder.
  Nested repository projects read their own canonical checkout subdirectory;
  an absent or escaped subdirectory never falls back to the repository root.
  Explicit execution/restore operations can still recreate it and clear the
  marker through main's lifecycle API.
  Optional `prRefs` are cached references, not ownership. `prProductions` records
  successful non-noop native PR creation (`pr`, `eventId`, `source: "pr-create"`,
  `createdAt`); `commitProductions` records native commit creation (`repository`,
  full `sha`, `eventId`, `source: "git-commit"`, `createdAt`). Native writes preserve
  this evidence across stale renderer updates. Forking copies references but not
  production evidence. Project-scoped relationship indexes are rebuildable from
  metadata and keep all matching nonarchived threads. See the
  [relationship spike](spikes/thread-pr-relations.md) for evidence limits and
  measured storage tradeoffs.
- **`agent-history.json`** is a versioned snapshot of the provider-format
  `LLMMessage[]` used to resume the agent loop after a restart (issue #993).
  Shape: `{ "v": 1, "messages": [ … ] }`. It is **not** append-only — context
  trimming replaces the whole file via an atomic write. Copse writes exactly
  `{"v":1,"messages":[…]}` and a newline, with no other whitespace, in pieces of
  about 1 MB to a temporary file that is then renamed over the old one, so a
  crash leaves one version or the other whole and main runs between pieces. A
  read of that layout splits it into messages and parses one at a time, so a
  history of tens of megabytes never holds main for long; any other valid JSON
  layout (a hand edit, say) is still read, by one whole-file parse. Tool-result
  images are stripped before the write (the tool can regenerate them), but
  user-prompt images stay inline as data URLs, so a thread that generates images
  carries them all here. Corrupt JSON, a missing
  file, or an unsupported future `v` fail closed to fresh provider history
  without damaging the human transcript in `events.jsonl` / `messages/`. Do not
  log history values. Besides conversational messages it may hold
  `{ "role": "provider_state" }` entries: opaque provider artefacts positioned
  where the provider produced them. The only kind today is OpenAI's
  server-side compaction item (see below). Provider state is a cache, never
  product truth: dropping it loses nothing the transcript does not still hold. Legacy electron-store keys `llm-history:<threadId>` are
  migrated once at startup (after legacy thread import, before the first window)
  when ownership resolves to exactly one `(projectId, threadId)`.
- **`acp-session.json`** is a private, versioned binding to one exact external
  ACP agent session. It stores the opaque session id plus agent, protocol,
  workspace, execution-target, and configuration-generation identity needed to
  resume safely after a restart. The file is atomically replaced with owner-only
  permissions and is not part of `meta.json`, `events.jsonl`, logs, telemetry,
  or transcript exports. Corrupt, incomplete, and future-version bindings fail
  closed instead of guessing a replacement session. Optional
  `transcriptCheckpoint` (`{ messageCount, prefixHash }`) records how much of
  `agent-history.json` the session already holds, so the turn that resumes it
  after a restart sends only what came after. `createdBy: "external"` marks a
  binding to a session the user started in a CLI and imported (see
  `importedSession` below). An imported Claude Code binding is only taken by a
  turn whose `CLAUDE_CONFIG_DIR` is the thread's own `acp-agent-config/` dir,
  where the import copied the session file, so the user's original is never
  written. An imported Codex binding resumes the user's own rollout and
  carries `sharedSessionFile` (`{ path, modifiedAt }`): when the CLI wrote to
  that file after Copse last did, the binding is cleared and the thread starts
  from its own transcript rather than resume turns it never showed.
- **`importedSession`** (in `meta.json`, optional) marks a thread imported from
  a Claude Code or Codex CLI session: `{ source: "claude-code" | "codex", key,
  importedAt, sharesOriginal? }`. `key` is a one-way hash of the source and
  session id, so a session is not imported twice; the raw id stays in
  `acp-session.json`. `sharesOriginal: true` says the thread's turns add to the
  user's original session file (a linked Codex import). An import also seeds
  `agent-history.json` with a text-only, labelled record of the CLI's turns, so
  no provider reads the CLI's tool calls as calls it made. A malformed value is
  dropped on read.
- **`history-edit-transaction.json`** is a versioned rollback journal written
  before a same-thread history reconstruction replaces `events.jsonl` and
  `agent-history.json`. It contains the prior folded thread, the prior provider
  history, and whether that provider sidecar existed. The replacement deletes
  the blobs of the messages it drops, so their large tool images are held as
  bytes here; the messages it keeps hold stored-image references to blobs that
  stay on disk. A thread or history read
  that finds this file restores the prior state before returning, so a crash
  cannot expose a transcript/provider mismatch. The journal is removed only
  after the replacement and its Undo snapshot are durable.
- **`history-edit-undo.json`** stores that prior state plus the revision hash of
  the committed replacement. It enables one-step Undo across app restarts while
  the current transcript still matches that revision. A later transcript
  mutation makes the snapshot ineligible. Both history-edit sidecars are
  atomically written with owner-only permissions and must never be logged.
- **`writer.lease.<epoch>`** names the process that holds the thread's writer
  lease (`writer-lease.ts`): host, pid, a per-process owner id, the fencing
  epoch in its name and a heartbeat. The highest epoch is the lease. A
  dispatcher takes it for each turn by creating the next epoch's file with an
  exclusive hard link, and marks it released when the turn ends; older epochs
  are removed, so one file remains. A record that is released, whose heartbeat
  is older than its time-to-live, or whose pid is gone on this host, is free to
  take over. It records its thread id, so a copied directory never looks owned.
  It is not part of a thread folder export.

**Ids in file names.** `<messageId>`, `<toolCallId>` and `<subagentId>` above are
the id as written only when it is 1–128 characters of `[A-Za-z0-9_-]` (UUIDs and
the usual provider ids). Any other id is spelled by `idPathSegment`
(`packages/thread-store/src/fold.ts`): a leading `~`, then the id's UTF-8 bytes (WTF-8 for lone UTF-16 surrogates, so distinct JavaScript ids do not become U+FFFD aliases)
with every byte outside that set written as `~XX` (upper-case hex). An escaped
name longer than 160 characters is replaced by `~h` plus a 16-hex-digit digest.
When a subagent's directory name is escaped, its spine `subagent` entry also
carries the original `id`. Threads written before this rule keep their old file
names, since loading reads refs from the spine rather than recomputing them.

**Ref containment.** Every spine ref is resolved against the directory its spine
lives in and must land inside `messages/`, `blobs/`, `subagents/` or `plans/`.
The store refuses to write any other path. On load, it treats a ref outside
those directories as a missing file, so the thread is skipped. A thread id must
name exactly one directory under its project. Existing symlink components below the
configured workspace root are rejected for project/thread directories, content refs,
and sidecars; on platforms supporting `O_NOFOLLOW`, file opens also refuse to
follow a symlink leaf. The component checks apply independently of that flag. Loads skip unsafe
content, hook inspectors report unavailable blobs, and writes reject unsafe paths.
The configured root may itself be a trusted host alias (such as `/tmp` on macOS).
These checks do not provide an OS capability boundary against concurrent directory
replacement by another process running as the same user. Existing files and spine
refs are not renamed or migrated by this validation.

## Spine line schema

One line per finalized `Message`, written **after** its OKF/blob files (the
append is the commit point). See [`spine-schema.ts`](../packages/thread-store/src/spine-schema.ts).

```jsonc
{
  "v": 1,
  "type": "message",
  "id": "<messageId>",
  "role": "user" | "assistant" | "error",
  "createdAt": 1712345678901,
  "model": "claude-sonnet-4-6", // optional: primary-chat model for this assistant turn
  "content": { "ref": "messages/<id>.md", "sha256": "<hex of body bytes>" },
  "promptRepresentation": "canonical-provider", // optional: Main-validated user input
  "reasoning": { "ref": "messages/<id>.reasoning.md", "sha256": "…" }, // optional
  "images": [{ "ref": "blobs/<imageId>.png", "mimeType": "image/png" }], // optional
  "visualEvidence": [{                 // optional; assistant-owned published proof
    "id": "<evidenceId>",
    "toolCallId": "<publishingToolCallId>",
    "kind": "screenshot" | "comparison",
    "caption": "Project order updates after the drag",
    "createdAt": 1712345678901,
    "assets": [{
      "id": "<assetId>", "label": "Before", "mimeType": "image/png",
      "width": 480, "height": 1520, "capturedAt": 1712345678000,
      "source": { "kind": "browser", "viewId": "…", "title": "…", "url": "https://…" },
      "dataUrl": { "ref": "blobs/evidence/<sha256>.dataurl", "sha256": "…" }
    }]
  }],
  "commandSummary": "…", // optional
  "reviewReport": { "status": "done", "startedAt": 1712345678901, "…": "…" },
  // optional: Copse Reviewer result anchored to the assistant turn it reviewed
  "startingCommit": "a1b2c3…", // optional: HEAD SHA the prompt started from (user messages)
  "dirty": true, // optional: working tree had uncommitted changes at send time
  "toolCalls": [
    {
      "id": "…", "name": "read_file",
      "args": { … } | { "ref": "blobs/<messageId>.tool-<n>/<hash>.args.json", "sha256": "…" },
      // inline when JSON ≤ ~2 KiB; otherwise spilled like results
      "status": "done" | "error",
      "result": { "ref": "blobs/<messageId>.tool-<n>/<hash>.result.txt", "sha256": "…" } | null,
      "editStats": { "additions": 1, "deletions": 2 }, // optional
      "deferred": true, // optional: the host held the call back without running it
      "commandPhase": { "state": "exited", "since": 1712345678901, "launched": true,
                        "exitCode": 0 }, // optional: run_shell/run_background lifecycle
      "subagent": { "ref": "subagents/<id>/", "kind": "explore", "status": "done",
                    "summary": "…", "model": "…",
                    "id": "<subagentId>" }  // optional; `id` only when the dir name is escaped
    }
  ]
}
```

`promptRepresentation: "canonical-provider"` records that Main accepted a user message's
body as the exact Main-validated, pre-dispatch content. Its content, including literal U+FFFC
characters and authored whitespace, stays unchanged when loaded, resent, or rebuilt as fork
history, even when no attachment chips can be projected. Later dispatch policy, such as PII
redaction, may still transform provider-bound text. Legacy messages without this marker or
Main-owned attachment projection provenance still use placeholder cleanup during replay. The
field describes stored bytes; it grants no dispatch authority. Generic renderer message creates
and appends strip it, while an exact accepted-source fork preserves it. An optimistic chip-bearing
renderer bubble remains unmarked until replaced by canonical input.

Tool-call blobs are named from the owning message id, the call's 0-based
position `<n>` in that message's `toolCalls`, and the payload's SHA-256, never
from the tool-call `id`. The payload hash is also the spine ref's `sha256`.
Changing output, arguments, display content or images writes new immutable
files before committing the replacement spine line. A failed spine commit
therefore leaves its earlier tool payloads readable, including when an earlier
sibling is added before an already-saved call or the same call receives a patch.
Tool-call ids come from remote providers and ACP agents: they repeat across
messages (`call_0`, Kimi's `functions.read:0`, a per-response counter), so an
id-named blob was overwritten by the next call that reused the id and the
earlier message then failed its hash check; and they can contain `/`, `..`, or
(on NTFS) `:`, which escaped or misnamed the file. Readers do not derive these
names: `result`, `content`, and `images` follow the ref stored on the spine, and
spilled `args` are recognised by matching the exact slot and hash-qualified name,
the previous `blobs/<messageId>.tool-<n>.args.json` name, or the legacy
`blobs/<toolCallId>.args.json` name. Existing threads load unchanged; no migration
or schema version change is required. A whole-thread rewrite writes current
names and prunes unreferenced payloads; incremental writes can leave harmless
unreferenced older blobs until then.

**Downgrading after writing hash-qualified args refs is unsafe.** Older builds
can treat a spilled args ref as the arguments themselves. A whole-thread rewrite
by such a build inlines that ref object and prunes the referenced args file.
After upgrading again, the current reader recognises the ref but its payload is
gone, so the thread can fail to load. Upgrading alone cannot recover deleted
payloads. Back up the complete Copse profile, including `workspace/`, before
opening it with an older build, and export needed conversations with a current
reader before downgrading. Recover an already-pruned payload from a backup made
before the downgrade.

Every ref written or prefetched must resolve inside the thread directory; one
that would escape it is not followed.

A read leaves large tool images on disk. When the store folds a thread, each
top-level `images[]` blob of at least 64 KiB (`STORED_IMAGE_MIN_BYTES`) is
sized, not read, and the folded `dataUrl` holds a `copse-stored-image:`
reference (thread, spine ref and sha256) instead; the ACP `content` image block
that repeats the same bytes gets the same reference. Smaller images and
subagent images are inlined as before. A window reads one image at a time with
`threads:stored-tool-image` as it nears the viewport, and the paired phone's
image request reads it the same way. Every store write reads references back
into image bytes before it explodes a message, so the transcript's own files
never hold one (the history-edit sidecars can, for messages whose blobs stay);
a reference whose blob is gone or no longer matches is dropped, as a fold
drops a tool blob that fails its hash check. A thread created from another
one's messages (a fork, a promoted side chat) therefore gets its own copy of
each image, and once main has created it the window points its copy's
references at the new thread's blobs (`withStoredImagesOwnedBy`), so the images
outlive a source that is deleted or drops them. A thread of a hundred generated
images folded to over a gigabyte of data URLs: sending it to a window hung the
main process, and folding it for several readers at once ran main out of heap
([`stored-tool-image.ts`](../packages/thread-store/src/stored-tool-image.ts)).

`commandPhase` is the last stage a `run_shell` or `run_background` command
reached (#3956): `queued`, `awaiting_approval`, `starting`, `running`, or a
terminal `exited` (with `exitCode`), `timed_out`, `cancelled` or
`not_started` (with `reason`). `launched` records whether a process was ever
spawned, so a command that never started stays distinct from one that ran and
failed; `backgroundTaskId` names the `run_background` task once there is one.
It is display metadata: the fold decodes it and drops a malformed value.

A `run_background` task usually ends after its tool call returned, often in a
later turn. Its first terminal stage (`exited`, `timed_out`, or `cancelled` when
it was stopped) is then written onto the same call by main, which rewrites the
owning message line in place before any completion wake starts. A completion
wake's `origin.operationId` is that task id, so a reader finds the command a
wake reports on by matching it against `backgroundTaskId`.

`model` on a spine line is the primary-chat picker id for that assistant
message. The transcript surfaces it only when more than one distinct primary
model appears in the thread; explore/CI subagent models stay on the nested
`subagent.model` field (already shown on their cards).

`reviewReport` is kept inline with the message that concluded the reviewed
turn, so multiple reports preserve their transcript position. The renderer
re-writes that message's line when its report settles, is dismissed, or has a
finding dismissed or restored; the transient `running` card is not written. Older
thread-level reports remain in `meta.json` and still fold/render as a trailing
card; writers do not migrate or discard them.

`createdAt` is stamped once, when the `Message` object is first created in the
renderer (`addMessage` in [`thread-helpers.ts`](../src/shared/store/thread-helpers.ts))
— for a locally-streamed turn that is the moment the renderer received the
chunk that started it. It is carried verbatim through every later write:
`persistence.ts`'s debounced/fire-and-forget `serializedWrite` calls, a
re-finalize triggered by a late ACP tool update (`tool_call_updated`), and a
whole-thread rewrite all serialize the `Message`'s own `createdAt`, never the
time the write itself runs (see #1411, where this was investigated and
confirmed: nothing on the write path re-stamps the field). `fold`/`explodeMessage`
(`packages/thread-store/src/fold.ts`) copy the value across unchanged in both
directions, so a reload never perturbs it either.
The one case where `createdAt` is _not_ a trustworthy occurrence time is a
provider stream that can redeliver already-occurred events after a reconnect —
for example a remote/cloud agent run resumed after a dropped SSE connection or
an app restart mid-turn. Those events carry no per-event provider timestamp
today, so each one is stamped with the time the renderer received the replayed
delivery, which can cluster many real, previously-occurred steps into a short
window. This is a receipt-time limitation of that transport, not a defect in
the spine's write path.

`startingCommit`/`dirty` are captured once, at send time, for a human-typed
prompt (via `git:prompt-state`) — the HEAD SHA the turn began on and whether the
working tree already had uncommitted changes. Best-effort: absent outside a
git repository, and not captured on paths that don't round-trip through main
before the message is finalized (e.g. resend).
Reconstruction (`foldThread`) folds `meta.json` + spine, resolves each ref, and
**verifies its sha256**. Most hash mismatches surface as a load error on that
thread (skipped), never silent corruption. Published evidence is deliberately
recoverable: a missing, corrupt, or non-PNG evidence blob folds into an explicit
unavailable asset so one damaged screenshot cannot hide the conversation around
it. Tool-call blobs are recoverable the same way when their hash does not match:
the result folds to a fixed "Tool result unavailable" notice (dropping
`appendedReminderLengths`, which index into the lost text), spilled args fold to
`{}`, and a mismatched ACP `content` or tool image is dropped. The store logs
each such ref. A _missing_ tool-call blob still skips the thread, because a read
failure may be transient and a later whole-thread save would otherwise persist
the notice over a recoverable file. `parseSpine` tolerates unknown `v`
and unknown fields, and **skips any non-`message` line**, for forward
compatibility. The round-trip is 1:1:
`foldThread(explodeThread(messages)) === messages`.

A finalized message may be written again with the same id when a late ACP tool
update supplies its arguments, response, or terminal status (including an update
that arrives between turns). The writer replaces that message's spine line in
place without reordering history, and writes immutable tool payloads before
the spine commit. In-progress tools are not re-finalized because v1 deliberately
persists only terminal `done` / `error` tool states.

The headless automation assembler keeps unfinished tool calls in its existing
in-memory store. Its saved message projection includes only terminal calls, so
neither progress updates nor an early primary `done` invent a completed call.
Prose, settled siblings and later completed bubbles still reach disk when an
earlier call remains unresolved, including a call held at a parked approval.
The normal serial writes reserve each message's existing ID and position; a
tool-only pending message can be an empty ordering placeholder. Provider-history
recovery already skips assistant messages with neither text nor tool calls.
Late terminal results replace the same saved message and call IDs in place
without replaying work or rewriting earlier unrelated messages. This does not
persist live tool state or add pending-card attachment for a project opened
mid-run.

## Queued-message deletion (`type: "queued_message_deleted"`)

Delete waits for the optimistic queued user message and queue metadata to reach
main. The saved pending entry is a UX condition, not delete authority: main also
requires its own durable `user_message_lifecycle` state to be `unaccepted`. Under
the existing project write queue, it then atomically replaces only that user-message line with
`{ "v": 1, "type": "queued_message_deleted", "id": "<messageId>", "recordedAt": 0 }`.
The record retains the ID, with no prompt text. Other spine entries retain their
bytes and order. Accepted provider history is not rewritten.

`user_message_lifecycle` contains only version, message ID, recorded time and
`unaccepted`/`accepted` state. Trusted renderer-source first append/create records
unaccepted state; a renderer update never downgrades accepted state or mints new
proof. `appendMessage` reports its actual serialized creation/update outcome.
Fresh receipt callbacks run synchronously inside that same queued operation.
A renderer-created thread earns unaccepted state and a creation callback only
when it is actually new and its complete initial message list is exactly one
user message. Every user ID in any other initial list is recorded as accepted
fail-closed, with no callback. Duplicate create never overwrites or remints.
Existing `createThreadWithResult` true/false semantics and its void wrapper remain.

After protected review and exclusive dispatch admission, main reserves the canonical
user ID by committing accepted state before provider execution. It reuses an
existing unaccepted ID only with a synchronous one-use claim; otherwise it reserves
a fresh main-generated ID. The returned ID must be carried through the canonical
transcript chunk and missing-bubble creation. Busy/cancel before admission consume
nothing. Legacy user IDs fail closed as accepted; full saves seal that conservative
state before dropping old message lines, so a later append cannot become fresh.
These calls and the prompt-review receipt/dispatch adapter ship in one composed
stack; the store alone is not proof of the adapter's admission ordering.

The spine replacement commits deletion before metadata cleanup. If the later
metadata write fails or the app exits, readers filter that retired ID out of the
pending queue; retrying Delete is idempotent. A synchronous trusted callback
revokes pending receipts for that project/thread/message across all senders after
the retirement commit and before metadata cleanup, including on a retry. Acceptance
and retirement share the project queue and cannot both win for the same ID. Stale metadata and full-thread saves
also filter retired IDs, and message appends reject reuse before writing referenced
content. This preserves the main-owned append/acceptance boundary: deleting an ID
does not make it eligible for a fresh append receipt. The renderer holds the note
against automatic dispatch while awaiting acknowledgement and leaves it held with
a visible error on failure. It removes the local bubble only after success.

Full saves preserve these non-message records, including across history edits and
recovery. This is transcript removal, not secure erasure: an unreferenced content
file may remain until normal pruning. Old app versions do not enforce retirement;
do not downgrade while relying on this recovery behavior.

A re-finalized message never overwrites a top-level file that a load verifies
strictly. Its prose, reasoning, rich blocks, images and attachment snapshots are
written first under `~rev-<sha256>` names, so a failed spine write leaves the
previous line resolving against intact files. Once the new line has committed,
the writer removes the replaced line's prose and reasoning files in `messages/`
(the original `<messageId>.md` / `.reasoning.md` or an earlier revision) that no
committed line references, and likewise each replaced subagent directory directly
in `subagents/`. A failed removal is logged and leaves an orphan; it
never fails the write. Superseded blob revisions (`blobs/~rev-<sha256>…`) can be
shared by two messages, so they stay until the next whole-thread save prunes
unreferenced files (a history edit or its undo, for example) or the thread is
deleted. A transcript read outside the store's write queue that took the previous
spine folds the committed one again rather than skip the thread.

A nested subagent transcript is replaced as a whole
([#4438](https://github.com/copse-dev/agent-pane/issues/4438)). Its prose, blobs
and own `events.jsonl` are written to a fresh `subagents/~rev-<sha256>/`
directory, where the digest covers the subagent id and every nested file's path
and contents; the parent's spine `subagent.ref` then switches to it in the same
commit, and its `id` is always present because the directory name no longer
spells it. A running subagent's partial transcript changes on every settled tool
call, so a failed write part-way through leaves the previous directory intact.
An unchanged transcript hashes to the same directory and reuses it.

## Machine-continuation line schema (`type: "machine_continuation"`)

Machine-triggered agent turns append a compact `started` record before dispatch and a
`finished` record afterward. Suppressed requests (`duplicate`, `stale`, or
`budget-exhausted`) append only the terminal record. The line stores operation and
turn-tree identity, timestamp, consumed continuation count when known, and the
normalized result. It never copies prompts, commands, model output, paths, or provider
history.

```jsonc
{
  "v": 1,
  "type": "machine_continuation",
  "id": "<auditEventId>",
  "operationId": "<stableOperationId>",
  "turnTreeId": "<humanTurnTreeId>",
  "recordedAt": 1712345678901,
  "budgetUsed": 2, // optional when not yet known
  "phase": "started" | "finished",
  "result": "completed" | "duplicate" | "stale" | "budget-exhausted" | "failed" // finished only
}
```

## Server-side compaction (`provider_state`, `type: "context_compaction"`)

First-party OpenAI models on the Responses API (`usesResponsesApi`, `store: false`)
are asked to compact server-side: the agent loop passes the prompt size at which to
do it (`serverCompactionThreshold`, 75% of the history budget, so it fires before
client-side trimming would drop anything), and the provider sends it as
`context_management: [{ type: "compaction", compact_threshold }]`. When the server
compacts it emits an encrypted `compaction` item in the stream. That item is the
only thing that carries the model's prior reasoning across the boundary, so:

- **Provider-history projection.** The loop stores it in `agent-history.json` as a
  `provider_state` message ahead of the assistant turn that followed it:

  ```jsonc
  {
    "role": "provider_state",
    "state": {
      "kind": "openai-responses-compaction",
      "v": 1, // projection version
      "model": "gpt-5.6-sol", // replayed only to this exact model...
      "endpoint": "", // ...on this endpoint ("" = first-party OpenAI)
      "itemId": "cmp_…",
      "encryptedContent": "…", // opaque; replayed verbatim, never inspected
    },
  }
  ```

  The next request sends the item instead of every turn before it (instructions
  stay). The turns it summarises are **kept** in the projection, so a provider or
  model switch, a rejected replay, or a lost sidecar falls back to the existing
  client-side trim over full history. Every adapter other than the matching
  Responses provider strips `provider_state` before building its request.

- **Canonical boundary.** `events.jsonl` gets a payload-free line recording that it
  happened, with provenance:

  ```jsonc
  {
    "v": 1,
    "type": "context_compaction",
    "id": "<uuid>",
    "recordedAt": 1712345678901,
    "provider": "openai-responses",
    "model": "gpt-5.6-sol",
    "projectionVersion": 1,
    "itemId": "cmp_…",
  }
  ```

- **Fallback.** If the endpoint rejects `context_management` or a replayed item
  (HTTP 400/422, or an in-stream error naming compaction), the provider retries the
  same request without it and stays off for the rest of the run; client-side
  trimming then owns the budget again. Chat Completions, OpenRouter, LM Studio,
  Anthropic, and compatible Responses endpoints never compact server-side.

A streamed compaction boundary is saved in output order: assistant text emitted before
it remains in the neutral fallback before the item, and only later text is replayed
with it. If a tool call is already pending at that boundary, the new item is declined
so its later result cannot become orphaned. The previous valid compaction item remains
usable, and the complete neutral turn remains available for fallback. A declined item
is not saved to provider history or announced as an accepted spine boundary.
Malformed or future-version opaque state in a history sidecar is discarded while
valid neutral history is retained; it is never passed into the replay adapter.

## Hook-run line schema (`type: "hook_run"`)

Always-on spine recording of hook executions — decision 6 of
[`docs/plans/hooks-and-feature-packs.md`](./plans/hooks-and-feature-packs.md).
Every hook execution (in-process `function` hooks fired by the registry, and
spawned `command` hooks such as Cursor permission hooks) appends one line:

```jsonc
{
  "v": 1,
  "type": "hook_run",
  "id": "<runId>",                       // unique; also names the stream blobs
  "event": "beforeShellExecution",       // canonical or dialect event name
  "hookId": "./audit.sh",                // registry id (function) / command string (command)
  "executor": "function" | "command",
  "turnId": "<uuid>",                    // emitting agent run (turn), when known
  "step": 3,                             // LLM-call index at emission (0 = pre-loop)
  "startedAt": 1712345678901,
  "durationMs": 42,                      // wall-clock
  "exitCode": 0 | null,                  // command hooks only; null = killed/spawn failure
  "parseOk": true,                       // stdout → response conversion succeeded
  "decision": { "permission": "ask", "agentMessageChars": 12 }, // normalized summary
  "error": "…",                          // function hook threw (truncated)
  "stdout": { "ref": "blobs/<runId>.stdout.txt", "sha256": "…" }, // command hooks
  "stderr": { "ref": "blobs/<runId>.stderr.txt", "sha256": "…" }, // command hooks
  "payload": { "ref": "blobs/<runId>.payload.json", "sha256": "…" }, // what the hook was handed
  "outcome": { "ref": "blobs/<runId>.outcome.json", "sha256": "…" }, // function hooks that acted
  "toolset": "<hash>"                    // → blobs/toolset-<hash>.json
}
```

- **Raw + parsed, both stored.** The response is _derived from_ stdout by
  parsing; the raw bytes (stdout **and** stderr) are blobs, so a debug print
  that corrupts a response is visible as `parseOk: false` next to the bytes.
  Empty stdout is an intentional no-response (`parseOk: true`). Function hooks
  run in-process with typed outcomes: no exit code, no stream blobs,
  structurally `parseOk: true`.
- **Both halves of the exchange.** `payload` is what the hook read: the exact
  stdin bytes for a command hook, the serialized dispatch payload for a function
  hook. `outcome` is the function-hook counterpart of stdout — the full text of
  every channel it applied (`injectContext`, `agentMessage`, `userMessage`,
  `updatedInput`, halt reason), which the `decision` summary only counts
  characters of. Together they are what the hook-card inspector reads back
  (`hooks:run-detail`). Both are bounded at capture with a visible truncation
  marker, and function-hook capture is skipped for a run that abstained — there
  is no effect to explain. Command hooks need no `outcome` blob: their raw
  response is already `stdout`.
- **Toolset fingerprint.** `blobs/toolset-<hash>.json` is a content-addressed
  snapshot of the tools offered to the model (sorted names + per-tool schema
  hash; see `toolset-fingerprint.ts`), written once and referenced by hash —
  toolsets change rarely, so dedupe makes this near-free. Assistant message
  lines will reference the same hash in a follow-up.
- **Forward tolerance.** Old readers use `parseSpine`, which skips any
  non-`message` line, so hook_run lines are invisible to fold/display/export
  paths by construction.
- **Full-save round-trip.** `writeThread` regenerates the spine from
  `thread.messages`, so it read-merges the existing `events.jsonl`: non-message
  lines survive rewrites verbatim (unknown future line types included), each
  staying anchored after the message line that preceded it, and the blobs they
  reference are exempt from stale-file pruning. Message-level appends
  (`appendMessage`) preserve them the same way.

## Decision line schema (`type: "decision"`)

Control-plane approvals (user, classifier, hook, system — including Guarded YOLO)
append a unified `decision` line. Redacted fields live on the spine; optional
structured extras (YOLO command text) go to `blobs/decision-<id>.detail.json`.
Tool argv lives on the tool call (inline under ~2 KiB, else the spilled
`blobs/<messageId>.tool-<n>/<hash>.args.json` its spine `args` ref names).
See [`decision-log-format.md`](./decision-log-format.md).

Legacy `permission_decision` lines remain parseable for older threads.

## Plan lifecycle line schema (`type: "plan"`)

Plan Mode artifacts (issue [#1080](https://github.com/copse-dev/agent-pane/issues/1080),
contract in [`plans/plan-mode-and-rewind.md`](./plans/plan-mode-and-rewind.md))
are thread-owned under `plans/<planId>/`. Each lifecycle transition appends one
spine line after the referenced files exist (same commit-point rule as messages
and hook runs). Zod source of truth:
[`plan-schema.ts`](../packages/thread-store/src/plan-schema.ts); published mirror:
[`schemas/copse-plan.schema.json`](../schemas/copse-plan.schema.json).

A committed plan makes its task nonempty for automatic blank-task cleanup, even
with no messages or composer draft. Both full and metadata-only loads derive the
session-only `hasSavedPlan` signal from committed plan events (not orphan files);
successful renderer plan saves set it immediately. Neither metadata writer stores
this signal. Ended plans retain it because their history is still saved content.
Explicit task deletion continues to remove the task and its plans.

```jsonc
{
  "v": 1,
  "type": "plan",
  "action": "create" | "revise" | "comment" | "approve" | "abandon" | "report",
  "id": "<eventId>",
  "planId": "<planId>",
  "revision": 2, // when the action touches a revision
  "createdAt": 1712345678901,
  "artifact": { "ref": "plans/<planId>/revision-2.md", "sha256": "…" },
  "state": { "ref": "plans/<planId>/states/<eventId>.json", "sha256": "…" },
  "commentId": "<commentId>", // comment
  "executionProfileId": "implementation", // approve
  "contentHash": "<hex sha256 of body>" // approve
}
```

- **Human-readable artifacts.** Revision bodies are markdown files; `meta.json`,
  `comments.json`, and `approval.json` are small JSON validated by the zod
  schemas. Plan drafts stay in the thread directory — not project knowledge —
  unless the user explicitly promotes them (#1068).
- **Forward tolerance.** `parseSpine` skips non-`message` lines, so plan events
  are invisible to fold/display until a consumer reads them explicitly.
- **Full-save refs.** `rebuildSpinePreservingNonMessageLines` keeps `plan` lines
  and exempts their `artifact.ref` paths from stale-file pruning (same as
  `hook_run` blobs).

Plan writers commit hashed immutable state snapshots through these lines. Readers
ignore uncommitted files and the mutable convenience projections; a corrupt committed
snapshot blocks execution. The `report` action records criterion results against the
exact approval identity. UI writes recheck idleness at the commit point. See the
[living plan task brief](./plans/plan-mode-and-rewind.md#current-task-brief) for scope.

## Catalog

`catalog.jsonl` is a cheap, **rebuildable** cross-thread index (one line per
thread) used by the `@`-thread picker. `path` is the thread's directory name
(its id) — relative, so the store stays portable. The absolute `events.jsonl`
path (`spinePath`) is resolved at read time by `loadProjectCatalog`, never
persisted. When the catalog is missing or unparseable it is rebuilt from the
thread directories.

## Export

Two exports sit side by side in the footer overflow menu
([`export-thread.ts`](../src/renderer/export-thread.ts)); both name their
download `<title-slug>-<YYYY-MM-DD>`.

- **`Export conversation (JSONL)`** writes a single self-contained `.jsonl`
  (`exportVersion: 8`): a `thread` header line then one `message` line per
  message, using the **same field names** as the spine but **inlining** the
  values the spine stores as refs (prose, tool results, full nested subagents,
  and published visual-evidence data URLs)
  so the export is one portable file. Built in the renderer from state it
  already holds.
- **`Export thread folder (ZIP)`** writes the thread's whole store directory,
  verbatim, under a `<threadId>/` folder inside the archive — spine, `meta.json`,
  OKF prose, blobs, plans, the history and history-edit sidecars, and nested
  subagent directories. The directory lives in the chat store, so the main
  process assembles it ([`thread-archive.ts`](../src/main/services/thread-archive.ts)
  over the `threads:export-archive` IPC, zipped by the dependency-free writer in
  [`zip-archive.ts`](../src/main/services/storage/zip-archive.ts)). The snapshot
  runs on the project's write queue so it cannot catch a save mid-flight, and
  refuses threads over `MAX_THREAD_DIRECTORY_BYTES` (512 MiB) rather than
  loading unbounded blob data into memory. Symlinks are skipped, never followed.

The JSONL stays the format for sharing a transcript; the zip is the
full-fidelity copy for debugging or moving a thread between machines.

```

```

### OpenAI hosted Git transfer checkpoint

`openai-agent-session.json` records the key hash (never the key), model, environment,
pending submission, terminal result, usage reporting and local Git transfer state.
Terminal artifacts are checkpointed before pending input is cleared. Retrying an
import therefore downloads/adopts the recorded output without replaying inference.
The transfer binds an absolute thread checkout to a snapshot tree and synthetic
transport base; `refs/copse/openai/<id>` pins that base and
`refs/copse/runs/openai-<id>` retains returned commits. Guest refs, ancestry and the
current local tree are checked before adoption. Completed transfers are replaced
by a fresh snapshot on the next task. These private sidecars are not chat messages.

### Reviewed queued prompt revisions

Protected native steering writes the canonical reviewed body to a fresh
`messages/revision-<sha256>.md` revision and atomically replaces the spine with its content
reference and accepted lifecycle line. The body currently referenced by the old spine
is never overwritten during acceptance. Stop before the spine replacement, or a failed
replacement, leaves that original prompt readable and unaccepted; the new revision is
unreferenced. Readers continue to follow spine references, without a second authority
store or automatic delivery replay.
