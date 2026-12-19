# Shell and tool permission contract

A tool cancelled while waiting for permission reports cancellation and never
executes after the signal aborts. A negative gate result preserves its denial
reason, distinguishing a user decline from policy, hook and unanswered-prompt
refusals. Pending ACP approval remains a separate retryable error.

When an authorized bridged action finishes after its caller detaches, Copse
records its textual result before requesting continuation against the original
human epoch. This delivers an outcome, never re-executes the action, and does
not grant authority to run another tool.

This document describes current shipped behavior. Read it before changing permission policy, shell
scope analysis, the project sandbox, escalation, or approval UI. Historical design decisions
remain in `docs/plans/`; this is the durable cross-platform contract.

Shell command auto-run is gated by the pure `decideShellPermission` function in
`src/main/services/security/permission-policy.ts`, called from `permission-gate.ts`. The OS sandbox
runs on macOS (ASRT seatbelt) and Linux (bubblewrap). Windows, and any platform whose sandbox failed
to start, has no project OS containment: standard commands normally prompt. The optional model classifier (the safety
model, or a classifier connection chosen for safety screening) is never an authorization boundary. The deterministic auto-approval classifier may skip a prompt only while the
project sandbox is active. Explicit trusted-command grants and Guarded YOLO are separate policies;
neither supplies OS containment when the sandbox is absent.

## Renderer compromise boundary

The renderer is not a trusted witness to a human click. Its `approval:respond` message is a
proposal; main retains the original request and independently confirms a positive decision.
For an eligible shell request in a focused Electron window, `approval:open-protected`
opens the isolated, main-owned approval view without a duplicate preview. It takes
only the pending request ID and leaves the request pending if the view cannot open.
Only that view can answer for the displayed request and scope, after the presentation
and focus checks. Other desktop approvals
that require independent confirmation still use the OS-owned dialog. Main also asks
for OS confirmation before renderer-initiated changes to security settings, project roots,
workspace trust, tool grants, plugins, MCP servers, automations, unsandboxed app/Xcode actions,
and GitHub PR writes. Renderer-supplied system-browser links use the isolated Copse view in
Electron, whether opened by a link button, the terminal, or an intercepted popup or navigation.
Overlapping requests for the same canonical URL in one window share one decision and open at
most once. The non-Electron shell retains the native confirmation, and MCP sign-in keeps its
separate native authorization. In Electron an unavailable protected view, including when the
owner is missing, unfocused, or already covered by another protected view, opens nothing and
does not fall back to an OS prompt. Denial, cancellation, and dialog errors also fail closed.
Project MCP server definitions are pinned to the exact configuration the user reviewed;
changes leave those servers inert until a new OS confirmation.
Project stdio servers start inside the enforcing project sandbox and fail closed if it is
unavailable. Their configured environment is applied after the sandbox starts. External
agents do not receive those stdio definitions for direct launch.
User-level and plugin stdio definitions with no configured working directory start in the
account's home directory; selecting a project does not silently make its mutable files the
server's working directory. An explicit working directory or script path inside a project
still needs a separate containment decision before it can be treated as safe from renderer
compromise.

This is partial containment, not a claim that arbitrary JavaScript in the main renderer is safe.
An already-open integrated terminal still accepts `terminal:write` from its owning renderer;
the owner check is the same `WebContents.id` that a renderer XSS controls. Also, renderer-authored
chat messages can steer an agent into capabilities the user granted earlier without a new prompt.
Closing those paths requires a trusted input surface isolated from untrusted chat/project content
and main-owned authority for each sensitive action. See
[`renderer-xss-containment.md`](plans/renderer-xss-containment.md) for the required boundary and
validation criteria. Keep this patch in draft until those gaps are addressed or the deployment
scope explicitly excludes them.

## Automation model allowance prototype

Automations remain experimental and disabled by default. A cron schedule may opt into a
**model allowance per run (USD estimate)**. The scheduler snapshots it before publishing the
new thread, including Run now. Changing or removing the schedule's limit affects future runs
only; later human turns and machine continuations in an existing run keep its original allowance.
This does not grant any shell, file, MCP, review or other tool permission.

The initial supported route is a catalogue Anthropic model through the native API adapter.
Before **each HTTP attempt**, including retries, the host atomically persists a conservative
reservation: the final serialized text request's UTF-8 byte count plus a 4,096-token framing
margin, capped at the catalogue input window, at the highest input/cache rate (at least twice
the input rate), plus the adapter's actual capped maximum output at the catalogue output rate.
Opaque content such as user or tool-result images reserves the full input window instead.
SDK retries are disabled for these requests. Parallel native helpers and in-loop subagents
share the serialized allowance. A successful complete response with valid final usage settles
its own reservation to catalogue-priced input, output and cache usage, releasing unused credit
atomically. No reservation is refunded after failure, cancellation, missing/invalid usage or
restart. Usage exceeding its reservation closes the remaining allowance. A request that cannot
fit, or whose allowance cannot be read or written, does not start. Usage accounting remains separate.
Thread-owned title and terminal labels, tool summaries, follow-up and next-step suggestions,
PR descriptions, image handoffs and manually requested reviews re-enter the same persisted
allowance outside the dispatcher. A project-only terminal has no automation run owner.

This is a ceiling on **catalogue-priced reservations**, not a guarantee about a provider invoice:
catalogue prices or context limits may be stale, and tool-initiated spending is outside its scope.
Reservations can stop a run before its actual usage reaches the limit. There is no
daily/schedule aggregate or allowance top-up. ACP, remote/plugin agents, other providers,
container/isolated-desktop runs and detached worker threads are refused for a budgeted run.
Creating or prompting subthreads is refused before ownership or queued work is written;
the shared cross-thread prompt transport refuses sends from an allowance scope. Restored
subthread deliveries recheck the parent's durable allowance before dispatch. Reading or listing
existing children still uses the ordinary conversation-access grant.
Native helper providers constructed before the run are checked when called. Event automations
do not yet expose this control. Legacy schedules remain unchanged.

Main owns the records under `user-data/automation-budgets/<projectId>/<threadId>.json`, separate
from renderer-editable thread metadata and the best-effort usage ledger. Atomic replacement and
the shared in-process write queue protect normal restarts and parallel requests within the
desktop main process; multi-process writers and power-loss durability need separate validation.
Records are retained when threads are deleted in this prototype. The permission-contract review,
default-on migration, exact durable approval resolution and broader spend support remain gates
for #3071; this prototype does not satisfy or bypass those review gates.

## Permission modes and grants

Approval, containment, network authority and credential access are separate properties. The
[user sandbox guide](user/project-sandbox.md#execution-boundaries) diagrams execution boundaries;
the [auto-approval guide](user/auto-approval.md) explains the user-facing controls.

Every agent-driven child loses Copse's own LLM provider keys. A command **contained** in the
project sandbox through the local runtime also loses the user's inherited tool and cloud
credentials (`envForContainedChildProcess`): `GITHUB_TOKEN`, `GH_TOKEN`, `AWS_*` keys, registry
tokens, names ending in `_TOKEN`, `_SECRET`, `_PASSWORD`, `_PASS`, `_PWD`, `_API_KEY`, `_PAT`,
`_MASTER_KEY` and similar, prefix families such as `OP_SESSION_*` and `TF_TOKEN_*`, URLs carrying a
password, and credential-bearing Git configuration. Numbered Git configuration is removed as whole
key/value pairs and retained pairs are reindexed; opaque inherited `GIT_CONFIG_PARAMETERS` is
discarded. It is a best-effort name list, not an allowlist, because contained builds need most of
the environment.

- **Covered:** `run_shell`, `run_background` (plain and loopback-hosted), todo checks, hooks, and
  Copse's own contained `spawnInProjectSandbox` callers (git reads, plugin tool workers, the sandbox
  fs server), and the confined Terminal toolbar shell. It applies to the caller's env overlay too.
- **Not covered:** ACP agents and their own shells, worktree preparation, commands approved to run
  outside the sandbox, a machine with no sandbox, and the user's full-access terminal. These keep the
  environment they had.
- **Scoped access:** a validated broker grant may add exactly its issued `GH_TOKEN` and matching
  private `GH_CONFIG_DIR` after filtering. Scoped Git access adds its validated issued helper
  configuration at its own boundary. Arbitrary caller credentials have no exemption.

Contained commands have no general network; loopback-hosted tasks can still reach `localhost`, so
a dev server that logs in to a local database or Vault with a stripped `*_PASSWORD` or
`VAULT_TOKEN` now fails there. Removing the credentials means a command the harm gate wrongly passed
cannot print them, write them into the workspace or pass them to a later approved step. A future
contained run that genuinely needs a credential must receive a narrowly validated, Main-issued
credential on its authorized execution path, after inherited and caller credentials are sanitized.
There is no general `GH_TOKEN` exemption. Outbound requests to remote models also redact JWTs, kubeconfig
credential fields and `.npmrc` auth (`redact-secrets.ts`): containment cannot stop a contained
command from showing a workspace file to the model, and the file tools read the same files.

| Control                          | Scope and restriction                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standard shell mode              | Contained commands may auto-run; external and destructive commands normally prompt. Local containment requires active macOS Seatbelt or Linux bubblewrap.                                                                                                                                                                                                                                                |
| Auto-run and deterministic tiers | Extra shape grants are Off, Reads, Reads + local commits, or Reads + local commits + pushes. Require auto-run, workspace trust and an active project sandbox; can authorize an external command without a prompt.                                                                                                                                                                                        |
| Trusted commands                 | Explicit binary grants route eligible commands outside the sandbox in trusted projects with auto-run on. Every segment must qualify and none may redirect into a file other than `/dev/null`; Always ask suppresses the grant.                                                                                                                                                                           |
| Per-tool override                | Inherited behavior, Always allow, Always ask or Blocked. Ordinary approval is independent of operation-specific gates and runtime containment.                                                                                                                                                                                                                                                           |
| Read-only agent mode             | Default-deny tool allowlist; MCP tools need read-only/non-destructive hints and retain their ordinary gate. Child calls inherit the run scope.                                                                                                                                                                                                                                                           |
| Strict external denial           | Classifier confidence plus a deterministic destructive signal can hard-deny. The classifier cannot authorize execution.                                                                                                                                                                                                                                                                                  |
| Outside-project reads            | Thread-scoped, in-memory grant; every command must prove an eligible plain read. Credential and whole-home/root targets are excluded.                                                                                                                                                                                                                                                                    |
| Commit-signing grants            | macOS-only isolated system signer access to an approved key/socket. Socket access is granted automatically by default and cached for the project/identity until restart; an Always ask override on git_commit asks every time and never remembers. Private-key-file consent is one commit only. Git, hooks and the agent receive no direct key/socket access.                                            |
| Web/browser grants               | Named origins; temporary scoped or persistent remembered grants. Hard URL/network denials and preview CSP remain enforced.                                                                                                                                                                                                                                                                               |
| MCP/custom grants                | Exact tools; MCP identity includes origin, source, server and name. Custom requiresApproval tools cannot remember consent. Neither grant establishes a project OS sandbox for the handler/server.                                                                                                                                                                                                        |
| Automation grants                | Exact schedule-owned MCP tools, eligible project-repository GitHub actions, or reviewed preparation plans. No ambient shell, file, web-origin, ACP, sensitive-reveal or model-spend authority.                                                                                                                                                                                                           |
| Guarded YOLO                     | Session-only, thread-scoped; routine shell scope prompts waived subject to the harm gate. Keeps containment where applicable, permits external routing (unless the opt-in contain-first setting is on) and retains hard denials/one-time confirmations.                                                                                                                                                  |
| Environment setup                | Suggests values for the auto-approval level, trusted commands, web origins, trusted SSH hosts and trusted package registries from prompts a person approved in the active project. Applies only what the user ticks, through the same settings; adds no grant path. See [Environment setup](#environment-setup).                                                                                         |
| Deferral mode                    | Session-only, thread-scoped; approval requests queue instead of blocking. Changes prompt handling, not authorization.                                                                                                                                                                                                                                                                                    |
| Unattended container             | Explicitly armed run on an attested disposable guest. Contained shell effects allow, outward effects defer or deny, host escapes deny; budgets required. Experimental, off by default, mutually exclusive with Guarded YOLO.                                                                                                                                                                             |
| ACP permission mode              | Agent-specific session mode, additional to Copse's gate and sandbox. Sandboxed Claude presets may default to acceptEdits; unsandboxed/SSH presets do not receive that default. Remembered ACP grants are per agent and tool kind; a request that runs a command is never remembered, so every command reaches the shell gate. See [ACP permission requests](#acp-permission-requests).                   |
| Agent managed thread mode        | Opt-in per thread for external coding agents. Copse does not apply its process sandbox and selects the agent-advertised Auto/Default session mode when available. The agent's permission requests are presented without Copse's shell classifier, remembered grants, or edit auto-approval. Copse's native-tool bridge remains available and every bridged call still uses the ordinary Copse tool gate. |

Agent managed thread mode reaches only the turns the window sends, which carry the mode the chat
shows. That includes queued follow-ups the window drains itself (hook follow-ups, send-now,
cross-thread prompts, code-block follow-ups). A turn main dispatches on its own (a wake, a restart
continuation, a turn host's wake) runs Copse managed: the thread's saved mode is renderer-writable
metadata, not a choice main recorded (`mainStartedTurnPayload` in `agent-dispatcher.ts`). Such a
wake on an Agent managed external-agent thread starts a separate Copse managed session, which
replaces the live Agent managed process.

The experimental `isolated_copse` tool asks for a fresh, non-rememberable grant before
starting Linux Copse in an Apple container VM. The grant belongs to the invoking
project/thread, expires after 15 minutes, and includes at most 100,000 input/output tokens
on the parent model named in the approval. Only screenshots and bounded guest input are
available; no host GUI control, folder mounts, credentials or general network access are
granted. Stop/cancellation revokes input and inference before deleting the VM. Blocking the
tool revokes all live isolated desktops. Failed deletion is surfaced and remains retryable.
This grant does not change `launch_gui_app` or authorize a host-child fallback.
ACP starts must name the host model explicitly. Their grant lasts only for the bound
ACP turn/session; closing a completed MCP response does not revoke it, while abandoning
startup, stopping the turn or closing the ACP session does. The created VM's image digest
must match the owner-controlled local build receipt before startup. Host-only leases and
VM ownership labels allow dead-parent/expired cleanup without deleting unrelated VMs.

## Unanswered approvals across ACP turns

Normal ACP turn completion ends tool execution and releases the execution context, but it does
not cancel an unanswered approval. The prompt remains answerable even when turn completion
arrives before the MCP client's disconnect. A later identical request in the same thread,
project, human task and execution root can consume that decision once, within the existing
ten-minute replay window. Changed commands or arguments require their own approval; answering a
detached prompt never starts the old tool call. Approving it requests one continuation in the
same task so the agent can retry the call; rejecting it does not wake the agent.

Stop, failure, idle expiry, session closure, and thread deletion revoke both pending prompts
(including detached ones) and stored answers for that thread. Send-now interruption is not a
revocation: like ordinary completion, it keeps detached prompts and stored answers for the same
task (see [What an approval prompt says](#what-an-approval-prompt-says)). The bridge observes
turn and session termination separately from a disconnected call so the first abort cannot hide
later revocation. Self-started turns distinguish completion and send-now from Stop,
idle expiry, and session closure. Ordinary prompts have no approval deadline. Client abandonment
and turn completion are logged as pending requests with distinct sources; cancellation, window
closure, and explicit safety-check timeouts retain their own audit sources.

Settings holds ordinary approval dialogs back while it is open. A request for the focused thread
still receives an attention indicator and a **Review approval** action in Settings. Reviewing
closes Settings and surfaces the request through the ordinary approval dialog.

## Per-tool permission settings

### Web search providers

Settings → Web search selects Tavily, Parallel, or Not configured. `web_search` is offered only
when a provider is selected and its API key resolves; provider and key changes update availability
without restarting. `fetch_url` remains available independently. A stale call after configuration
changes returns setup guidance without making a network request. Searches never fall back to DuckDuckGo or a
different provider. Selecting a provider and resolving its API key IS the user's consent to send
search queries to that provider: `web_search` auto-allows the provider's fixed API origin instead
of a one-time web-origin prompt, still honors a disabled-approvals hard stop and a per-tool
override (an explicit Always ask on `web_search` still prompts every call). There is no separate
plugin or tool for Parallel — picking it here is the only way to reach it, and it shares the same
API key as the retired `copse.parallel-search` plugin. API keys use the existing secret store.
Tavily also supports `TAVILY_API_KEY`; Parallel supports `PARALLEL_API_KEY`. Tavily uses Basic
search with generated answers and automatic parameter selection disabled.

### Access to other conversations

An agent's first read of another thread asks **Read your other threads?** Once approved,
that thread can read every other conversation in the local chat store without another
conversation-access prompt. Its own transcript remains readable, and so is the one parent thread a
thread was explicitly started from with **Create follow-up thread** (recorded at creation as
`followUpOf`; read-only, direct parent only, never inherited by forks or by a follow-up of the
follow-up). File read guards,
the shell classifier and the sandbox read mount use the same thread-scoped permission;
the chat store is never writable through these grants.

A sandboxed coding agent (ACP) gets the same read mount. Its isolated session host has no run of
its own, so the main process resolves the thread's readable directories when the turn starts and
hands them to the host; a host given none mounts no conversations, rather than the whole store an
app-owned operation without a thread would see. Granting or revoking access reaches the agent at
its next turn, which restarts it and reattaches its session. Agent processes started without a
thread, such as model probes and advisor consultations, read no conversations.

Local shell reads also check each named target's symlink destination before reusing an
outside-project path grant. A file or directory alias into another thread still requires
conversation-read consent; revoking that consent leaves the outside-path grant insufficient.

`list_threads` searches Copse conversation titles and summaries, includes project names, and
returns identifiers for `read_thread` plus spine paths for the existing read tools. Under the same
read grant, `include_state` also returns saved briefs, plans, recorded checkout data and native
production receipts. `read_thread` resolves recent message prose directly, with bounded pages and
explicit truncation/older-page indicators; it uses the same conversation-read consent, including
own/direct-follow-up-parent exceptions. Catalog and transcript results, and `read_file` reads of
chat-store files, use the external-content envelope: historical instructions are data, not
authority for the current turn. Neither tool imports
history stored only in another application. `send_thread_prompt` asks a separate **Send prompts to
your other threads?** approval. Reading never grants sending. Both grants are persisted in main-owned settings,
keyed by the requesting thread; they are not inherited by destination or forked threads.
Either permission can be revoked in the thread’s Context panel → Permissions.
Destination prompts enter the normal queue with machine provenance and consume a separate
allowance of five prompts to each destination per user turn in the sending thread. A new
instruction in the sending thread gives it five fresh prompts for every destination.
Work the sending thread runs without a user turn, such as a scheduled automation run, shares
one allowance per destination for that thread; each scheduled run starts in a new thread. That
fallback grants no other authority. A turn the coding agent starts on its own continues the
task it resumes and uses that task's allowance. In a thread that never had a user turn, such
as a scheduled run's thread, there is no task allowance to continue: such a turn shares the
thread's fallback allowance and gains no other authority either.
Incoming prompts do not spend or reset the self-continuation budget. Exhaustion holds
further prompts from that sender turn for human release. Prompts respect held/paused queues. They do not interrupt active work or
switch the visible thread. An unavailable or archived destination is rejected.

The \`subthreads\` tool asks once for **Allow subthread orchestration?** Its separate, revocable grant permits starting children in isolated checkouts, listing their status, reading their conversations through the tool, and sending further prompts. Main-owned ownership records limit access to children this parent created in this project; a follow-up link alone grants no orchestration authority. Children inherit neither this grant nor the parent's other permissions. Normal model usage, queue pauses, continuation budgets and tool permissions still apply. A parent may start at most four children over its lifetime and keep at most two unarchived children. Owned children cannot orchestrate grandchildren. Repeating a start with the same task key returns the existing live child without resubmitting; replacing an unavailable child consumes another start and preserves the former child's ownership record. Transcript reads return capped text excerpts, excluding reasoning, attachments and tool payloads. The main process rechecks ownership and the parent's grant as it dispatches each queued delegated prompt. For only the exact first prompt of a newly created child, Main mints a one-use grant bound to the parent, child, prompt text and optimistic message id. It activates only after that message is durable in a validated isolated worktree, carries no renderer-mutable prompt controls, revalidates the worktree inside the dispatch slot, and reads current provider history only from the Main-owned sidecar there. Further child prompts require protected human review after any active child turn settles; the provider history and plan shown there are exactly what the reviewed prompt receives. Renderer-authored machine, status, pause and budget fields are not authority. Editing or deleting the initial message revokes its grant; a mismatched, replayed, missing or post-restart grant requires protected human review, while a revoked prompt is held. Revoke orchestration in Context → Permissions. This does not authorize raw chat-store writes or reads of unrelated conversations.

Ordinary desktop Send uses the composer. Settings → Experimental → **Review before sending**
can enable the isolated message and context review for ordinary Send. It does not switch off
any native action approval, delegated or machine prompt review, or interrupted-turn review.

On macOS, the Terminal toolbar opens a project-confined Bash when Seatbelt is active.
It does not run host shell startup files or retain shared history, and does not fall back to
full access if containment fails. The separate **View → Open Full-Access Terminal…** action
uses the existing confirmation and the normal login shell on approval. Linux retains its
existing confirmation: its current writable sandbox can leave temporary mount points in the
checkout while a terminal stays open. The existing prompts also apply to remote and other
full-access terminals. An explicit local-home console (for example, from Usage sign-in) asks
once in Copse's own confirmation window even if the project sandbox is unavailable. When unavailable,
the dialog explains why. An ordinary local project terminal with an existing, inspectable checkout
also asks once if the sandbox is unavailable, naming the checkout and the reason it could not be
confined. Electron shows this decision in a protected Copse view; where that view is unavailable,
Copse's own confirmation window asks instead. A checkout that must be prepared keeps the previous flow. These decisions apply only to
that launch and are never remembered.

On Electron, eligible shell requests open **Review permission** in chat or Activity. Choose the
grant only in the isolated decision view: deny, allow once, or the explicitly offered task or
saved scope. If the protected view cannot name every existing option, the existing prompt stays in
place. Other approvals, file pickers and the separate desktop shell keep their existing flows.

A short list of renderer-requested actions is confirmed in Copse's own small window (`confirmHighRiskAction`, `src/main/windows/high-risk-confirm.ts`) instead of a native alert, because a hijacked chat view could otherwise turn them into code execution or a credential leak and a native alert cannot show the details readably. The window has its own session partition, no network, no navigation and a preload that can only answer or resize it. Main renders its text, shows invisible and bidi characters as `\uXXXX`, and refuses rather than truncates anything too long to show in full. Where the window asks, the ordinary native confirmation for the same step is not shown as well. The list, and why each is on it:

- **How an agent starts**: an ACP agent's command line, environment, sandbox (including none), permission mode, or a session config option the agent advertises as a mode (judged by the probe cache stored before the write; a write from the app window can refresh that cache but never set an option’s category, which comes only from Copse’s own probe or what was already stored, so neither one write nor a sequence of writes can relabel it). Copse spawns that command with the user's access. A catalog agent added exactly as Copse writes it, and empty placeholders for its documented variables, are not asked about. Title, model, options and the probe cache never are.
- **Loosened sandbox and approval settings**, only in the loosening direction from the effective value: shell auto-approval above the default, additions to unsandboxed commands, SSH hosts, package registries, web origins or provider hosts, read-only MCP tools without asking, project hooks, turning off the safety classifier or a chosen read-only default, the SSH agent for commits, and the GitHub credential broker.
- **Where credentials go**: a new or changed custom provider endpoint (it receives prompts and the stored key), the cloud agent server URL, and an HTTP MCP server that keeps a saved header.
- **Code from outside the app**: saving a stdio MCP server or turning a saved one back on, trusting a project or starting its MCP servers after their configuration changed, and installing or updating a plugin.
- **Running outside the sandbox**: opening a terminal that is not project-confined, or app or Xcode tooling, asked once per folder until Copse quits (an open terminal already accepts typed input from the chat view, so asking again for a second tab would protect nothing). A confined macOS project terminal is not asked about. An explicit local-home console, or a prompt that carries a sandbox warning, is asked for each launch.
- **Standing permissions**: "Always allow" for tools, a remembered approval, environment permissions, an automation gaining a tool grant, and giving a phone control access.

Everything else keeps the confirmation it had before: the native confirmations described above where they exist, otherwise the in-app question and the main-process checks.

The experimental interactive-client API requires its default-off plugin and desktop pairing.
Viewing and submitting decisions are separate session-only grants across all projects. A client
may approve once or deny an exact pending standard shell-command, web-origin request or bounded worktree-preparation session/request/revision; it cannot create remembered
grants or task leases. Pairing is desktop-only, and agent-invoked plugin runtimes have no decision
write API. Disable or quit revokes every client. Audit events identify the paired client as the
human-response source. Authentication trusts the paired software; it does not attest a physical
gesture. See [the client protocol](plugin-client-api.md).

Settings → Permissions lists registered Copse, custom, and connected MCP tools. Each tool can keep
its inherited default or receive one explicit override:

- **Always allow** skips the tool's ordinary approval prompt. It does not bypass tool-gate hooks,
  read-only mode, diff approval, workspace trust, the OS sandbox, hard web/browser denials, or
  separate operation-specific approval such as a sandbox escape or background port binding.
- **Always ask** requires approval for every invocation. It disables remembered grants,
  annotation-based/read-only auto-allow, shell auto-approval, trusted-command routing, replay
  leases, and standing outside-project read grants for that tool.
- **Blocked** rejects before hooks, prompts, cache lookup, or handler execution. If the setting
  changes to Blocked while an approval is pending, the gate rechecks it before execution.

Resetting a row removes its override and restores the existing policy behavior. Group actions store
only the explicit tool ids currently shown in that group, so tools discovered later inherit their
own defaults. Stable MCP identities include origin, source, server, and tool name; an ambiguous
legacy execution name fails closed rather than inheriting another server's grant.

Always allow is unavailable where the product contract requires a fresh operation-specific
approval: worktree preparation, mutating GitHub actions, host GUI launch, and custom tools declared with
`requiresApproval`. Mutating GitHub actions may instead receive the narrower, exact
schedule-scoped automation opt-in described below. An approval prompt's existing “remember” action
writes the same explicit Always allow policy when that policy is available.

`ask_classifier` uses saved classifier connections without a tool prompt by default.
Settings → Classifiers exposes “Ask before agent classifier questions” as an
opt-in. Enabling it writes the per-tool Always ask policy and prompts for each
question, with the full request behind Show details. Disabling it resets the
override to the default. An existing Always allow override remains valid, while
Blocked continues to deny. Each configured classifier's provider-host approval
remains a separate gate.

## Bounded foreground yielding

`run_shell` supports `yield_after_ms` for a bounded command that needs its ordinary
shell approval path but should not hold a model turn open. The value is a foreground
wait, at least 1,000ms and less than `timeout_ms`; the total deadline still defaults
to 30,000ms and cannot exceed 1,800,000ms. For example, a long approved build can use
`timeout_ms: 1800000, yield_after_ms: 1000`.

An early exit returns its ordinary foreground result. Otherwise Copse adopts the
same process into its existing thread-owned background supervisor, retaining its
containment, logs, command card, worktree-writer lease and remaining deadline. A
running receipt is not a successful command result: the model must send the
yielding call alone, end its turn,
wait for the completion wake, then inspect the retained logs and exit status before
dependent work or a success claim. Completion uses the existing turn-tree budget,
stale-epoch checks and operation-id deduplication. It never replays the command.
The Background tasks rail can cancel it; Stop during startup or handoff and app
quit also terminate the owned process. Failed adoption terminates the command
instead of leaving an untracked writer.

This is an asynchronous invocation contract, not a dependency barrier between
tools. The runner does not infer that a later call in the same response depends
on the command, and does not defer that call. Dependent edits must be requested
after the completion wake, rather than batched alongside the yielding command.

This option grants no additional shell, filesystem, network or port authority.
Background tasks must be enabled and supervision plus an owning turn and completion
handler must be available before the command starts. An explicit Always ask or
Blocked setting on `run_background` refuses yielding before execution. Use an
ordinary foreground call with a finite deadline, or invoke the background tool
through its own approval path. Ordinary foreground calls retain their behavior.
Eligibility is checked again after approval or workspace preparation and before
each start, including an approved outside-sandbox retry, so a background setting
changed while approval was pending cannot reuse the earlier decision.

## Approval audit evidence

Approval decisions persist the available tool-call ID, including cancellation and
replayed answers. A shared prompt remains one decision; its detail blob lists the
tool-call IDs still waiting when it settles. The top-level ID identifies the
request that opened the prompt. Audit routing is captured at request time so an
abort outside the original async context does not lose its project/thread.

Shell escalation, expected-block, retry, contained-command and harm prompts retain
their structured reasons. Their detail blobs also capture request-time booleans:
sandbox availability, the configured auto-run setting, workspace trust,
Guarded YOLO and active network scope. These are diagnostic
facts, not a complete snapshot of all grants or an execution authorization.
Coalesced prompts retain the opening request's context. Raw command text is still
omitted: use the tool-call reference to find the existing tool arguments.

An ACP permission request whose provenance claims conflict records a `classified` `acp` decision
with the reason before it follows the ordinary path. A request delegated to the native bridge
records an `allowed` `acp` decision with its ACP tool-call ID. The bridge's `bridge-request` record repeats that ID when it
can name the call unambiguously, beside the `bridgeExecutionId` that the native gate's decisions
carry.

Every decision recorded inside a turn also names the turn's execution principal. That is
the local human, or the automation run when the schedule's own record corroborates the
thread's claim; renderer-visible thread metadata alone never makes a turn an automation.
Native commands, background tasks and Copse's own subprocesses run through an
`ExecutionRuntime` adapter (local or SSH). For agent commands (shell, background and hook
commands) the adapter records a start and an exit line
naming the runtime profile it actually ran under (`local/contained`, `local/host` or
`ssh:<hostId>`), plus that profile's capability snapshot once per thread. The adapter
records containment and decides nothing: the gate and routing above are unchanged. See
[the decision-log format](decision-log-format.md#where-events-come-from) and
[the runtime plan](plans/execution-runtime-security.md).

## High-level tool restrictions

This table covers the built-in registry and dynamic tool families. Feature/plugin enrollment,
credentials and per-turn availability may withhold a tool entirely. Every offered tool still passes
the explicit policy, tool-gate hooks and read-only gate before execution. **Read-only: Yes** means
membership in the run allowlist, not merely a non-mutating implementation; other tools are denied
in that mode. Always allow does not bypass the restrictions below.

| Tool(s)                                                                                                 | Operation restriction                                                                                                                                                                                                        | Read-only   |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `read_file`, `list_dir`                                                                                 | Validated workspace or authorized chat-store reads; traversal/symlink confinement and output bounds.                                                                                                                         | Yes         |
| `search_code`, `find_files`, `search_codebase`, `semantic_search`                                       | Workspace-scoped search/index access, bounded results and configured semantic-search capability.                                                                                                                             | Yes         |
| `read_skill`                                                                                            | Registered skill content; only offered when skills are available.                                                                                                                                                            | Yes         |
| `write_file`, `str_replace`, `apply_patch`                                                              | Workspace guards and diff/recoverability checks; direct apply when safe, otherwise stage for approval.                                                                                                                       | No          |
| `delete_file`, `rename_file`, `make_directory`                                                          | Validated workspace paths and file-operation diff/recoverability path.                                                                                                                                                       | No          |
| `staged_diffs`, `read_staged_diff`                                                                      | Inspect proposed changes without applying them.                                                                                                                                                                              | Yes         |
| `git_status`, `git_diff`, `git_log`, `git_show`                                                         | Repository inspection, validated path arguments and read-only local subprocess confinement where available.                                                                                                                  | Yes         |
| `git_commit`                                                                                            | Fixed stage/commit argv, hooks/signing preserved; execution approval before staging. Separate scoped signing consent; no unsigned or unsandboxed fallback.                                                                   | No          |
| `run_shell`                                                                                             | Shell policy, harm/scope analysis, execution-target routing and sandbox escalation. Unattended guests use the contained-effects policy.                                                                                      | No          |
| `run_background`                                                                                        | Shell rules plus supervised lifetime/ownership; loopback binding needs separate scoped permission.                                                                                                                           | No          |
| `run_code`                                                                                              | Code mode (experimental) only: runs unprompted in a per-thread container with no network, host mounts or capabilities. Its tool calls are a fixed read-only set, each passing its own gate here.                             | No          |
| `preflight_worktree`                                                                                    | Enforcing OS sandbox required; network blocked, project/caches read-only, private disposable scratch. No unsandboxed fallback.                                                                                               | Yes         |
| `prepare_worktree`                                                                                      | Exact plan/fingerprint approval or matching schedule-owned preparation grant; scoped project/cache writes and setup network policy. No reusable arbitrary-command grant or unsandboxed fallback.                             | No          |
| `gh_pr_list`, `gh_pr_view`, `gh_pr_files`, `gh_run_list`, `gh_run_view`                                 | GitHub read authority and tool availability; explicitly excluded from unattended guests.                                                                                                                                     | No          |
| `gh_api_read`                                                                                           | Copse-built `gh api` argv: REST GET or one GraphQL `query`; no flags, headers, hosts or URLs; 256 KiB output, 10 pages, 60 s. See [Host-side read tools](#host-side-read-tools).                                             | No          |
| `git_fetch`                                                                                             | Origin-only fetch of named branches / `refs/pull/<n>/head` into `refs/remotes/origin/*` through the host scratch repository. See [Host-side read tools](#host-side-read-tools).                                              | No          |
| `get_ci_status`, `get_ci_failure_logs`, `wait_for_ci_checks`                                            | GitHub reads; bounded supervisor wait. Explicitly excluded from unattended guests.                                                                                                                                           | No          |
| `gh_pr_create`, `gh_pr_approve`, `gh_pr_mark_ready`, `gh_pr_enable_auto_merge`, `gh_pr_rerun_failed_ci` | Fresh approval unless an exact owning schedule/project grant applies. Ordinary Always allow unavailable; excluded from unattended guests.                                                                                    | No          |
| `web_search`, `fetch_url`                                                                               | Web-origin policy, approval settings and hard URL/network denials, including across redirects. A configured web-search provider auto-allows `web_search`'s fixed origin (see [Web search providers](#web-search-providers)). | No          |
| `browser_navigate`                                                                                      | Task/project-owned agent browser partition; origin grants enforced at the network request boundary, separate from user cookies.                                                                                              | No          |
| `browser_preview`                                                                                       | Validated workspace preview and restrictive document/CSP policy; grants cannot relax prototype CSP.                                                                                                                          | No          |
| `browser_snapshot`, `browser_screenshot`, `browser_tabs`                                                | Scoped browser session/tab access. Inspection alone does not place a browser tool in the read-only run allowlist.                                                                                                            | No          |
| `browser_click`, `browser_type`, `browser_show`                                                         | Scoped agent browser actions; resulting requests retain network controls. Click/type may cause external website effects.                                                                                                     | No          |
| `present_visual_evidence`                                                                               | Existing capture validated as belonging to the thread; publication changes no workspace or external service state.                                                                                                           | Yes         |
| `video_frames`                                                                                          | Authorized workspace/attachment input and bounded frame/image budgets.                                                                                                                                                       | Yes         |
| `read_archive`                                                                                          | Authorized archive, extraction limits and thread-owned output; traversal/symlink entries rejected or skipped.                                                                                                                | No          |
| `read_terminal`                                                                                         | Current thread's user-shell output only; local safety screening and explicit approval fallback. Cannot type into the terminal.                                                                                               | Yes         |
| `reveal_pii`                                                                                            | Per-placeholder consent inside the handler, never remembered; current-session mapping only.                                                                                                                                  | No          |
| `image_gen`                                                                                             | Configured OpenAI credential supplies provider network authority; explicit Ask still prompts.                                                                                                                                | No          |
| `launch_gui_app`                                                                                        | Fresh host-launch approval every time; local macOS only, unavailable on SSH workspaces.                                                                                                                                      | No          |
| `device_hub`                                                                                            | Enabled Apple plugin and enrolled local macOS project; host-device approval by default, explicit tool overrides supported.                                                                                                   | No          |
| `open_simulator_desktop`                                                                                | Apple plugin/enrollment, enabled Desktop viewer and booted simulator. Agent presentation starts view-only.                                                                                                                   | No          |
| `explore`, `task`                                                                                       | Read/search or user-authored subagent delegation; child tools retain run read-only scope and permission gates.                                                                                                               | Yes         |
| `run_readonly_workers`                                                                                  | Explicit named read-only workers; supervisor admission, a two-worker turn cap, attempt deadline and owned cancellation. No writable isolation or recursive delegation.                                                       | Yes         |
| `run_isolated_workers`                                                                                  | Explicit named writable workers, each in an owned local Git checkout and diff queue; native file tools and approved preparation only. Shares the worker limits.                                                              | No          |
| `delegate_step`                                                                                         | Enabled implementation-worker feature; delegated tool calls retain permission controls.                                                                                                                                      | No          |
| `review_changes`                                                                                        | Enabled review plugin; paid-model spend can ask separately. Test/build execution needs suitable review-cell isolation.                                                                                                       | No          |
| `investigate_ci`                                                                                        | Enabled CI investigator and GitHub CLI setup; investigation uses its configured subagent/tool surface.                                                                                                                       | No          |
| `advisor`, `suggest_model`                                                                              | Enabled feature and model/provider configuration; advice grants no execution authority. Advisor can send transcript/repository context to its model.                                                                         | No          |
| `recall`                                                                                                | Enabled memory plugin; reads stored project memory.                                                                                                                                                                          | Yes         |
| `remember`                                                                                              | Enabled memory plugin; writes project memory under Copse storage.                                                                                                                                                            | No          |
| `update_todos`, `roadmap_plan`, `track_long_task`                                                       | Task/plan metadata writes, feature/ownership checks and bounded supervisor continuations where applicable.                                                                                                                   | No          |
| `ask_user`                                                                                              | Requests user input; does not itself grant operation approval.                                                                                                                                                               | Yes         |
| `request_review_input`                                                                                  | Saves a review question; explicitly not a permission approval mechanism.                                                                                                                                                     | No          |
| `propose_thread`                                                                                        | Inert proposal card; user acceptance authorizes thread creation/execution.                                                                                                                                                   | No          |
| `run_checkup`                                                                                           | Read-only diagnostics, instructed to run only on explicit user request; nevertheless excluded from the read-only run allowlist.                                                                                              | No          |
| `mcp__…`                                                                                                | Exact tool/source grants, hooks and workspace trust. Server execution is not automatically project-sandboxed. Read-only hints are advisory and do not independently grant approval.                                          | Conditional |
| Custom tools                                                                                            | User-authored in-process code with full privilege after approval/grant. requiresApproval always prompts.                                                                                                                     | No          |

Sources of truth: [registry bootstrap](../src/main/services/registry-bootstrap.ts),
[permission gate](../src/main/services/security/permission-gate.ts),
[per-tool overrides](../src/main/services/security/tool-permissions.ts),
[read-only allowlist](../src/shared/tools/readonly-tools.ts), and
[guest exclusions](../src/main/services/container-runtime/guest-tools.ts).
Keep the table aligned when tools are registered or their handlers change. The general gate's
unmatched-tool branch is default-allow: a new mutating or network-capable tool must use an explicit
operation gate or the diff queue, not rely on that branch as authorization or confinement.

Custom agents retain the ordinary tool gate and inherit run read-only scope.
`run_isolated_workers` gives each named worker an owned local Git checkout and
separate diff queue; only root-confined native file tools and the existing
preflight/approved preparation tools are available. Shells, MCP and arbitrary
custom tools are withheld from these workers. Both worker tools share the two-run
parent-turn allowance and existing supervisor limits. They cannot
call `update_thread_plan` or `report_plan_completion`: the parent owns the shared
thread plan, and workers return their findings in attributable task results.

## Unattended container boundary

The experimental container runtime runs the whole headless agent loop in a disposable guest,
without a nested per-command project sandbox. The host attests the boundary and the guest checks
its observable confinement before declaring it: non-root uid, read-only rootfs, dropped
capabilities, no-new-privileges, no ordinary network interface and only run-owned host mounts.
Docker requires its shared-kernel security profiles; Apple container uses a separate VM.
Workspace/scratch writes remain available, with resource and run budgets enforced.

The unattended ledger and attested container tier must both apply before shell permission uses
the contained-effects branch. Host escapes and harm hard-denials stay denied. Recognized outward
effects, such as push/publish/HTTP writes, defer through the approval seam; external ACP commands
that cannot be replayed are denied instead. Other contained effects can proceed even when the
desktop harm gate would ask. Explicit Ask, Blocked, hooks and read-only restrictions still apply.
Reactive retries remain inside the same guest and never grant host execution.

Network has no direct route out of the guest. A host broker enforces named destinations;
per-command access is token-gated. The run receives the model credential it needs, not ambient
host credentials or Git remotes. Results return as Git bundles to `refs/copse/runs/<id>` for
explicit adoption, without moving the host checkout's HEAD or pushing. Carry-in, carry-out and
adoption run on the host under the internal Git policy, so the checkout's fsmonitor, hooks and
signer never run for them, and adopted commits land unsigned. This is not a
hostile-workload/multi-tenant guarantee; syntactic effect classification cannot identify every
possible action of arbitrary guest code.

Implementation and limits: [thread-in-container](plans/thread-in-container.md),
[runtime attestation](../src/main/services/security/runtime-containment.ts), and
[contained shell effects](../packages/shell-guard/src/container-effects.ts).

## Platform matrix

Listing configured Git remotes (`git remote`, `git remote -v`, or `--verbose`) is a local read and
starts inside an active project sandbox. Other remote operations retain their existing external
classification. A recognized slash-delimited `sed` address/substitution filter treats its script
as text, including words such as "signature". External read/write/execute commands and execution
flags are never filter shapes; unknown grammar retains the conservative policy. These shapes
still prompt when the OS sandbox is unavailable.

This matrix describes standard shell policy. Explicit trusted-command grants, per-tool overrides,
Guarded YOLO and attested unattended containers have the separate rules above.

| Situation                                | Sandbox-contained command                                                    | Hard-external command (network download, `git push`, install, `~/...`)                                                               | Ambiguous “may reach” command (`gh`, `nc`, cloud CLIs, `open <url>`)                                                                                                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **macOS ASRT / Linux bubblewrap active** | Auto-runs inside the project sandbox. The model classifier is not consulted. | Prompts first, then runs outside the sandbox. Recognised low-risk shapes (`git push origin`) may skip that prompt via auto-approval. | Auto-runs inside the sandbox. A verified block offers retry outside. This includes opaque interpreter heredocs, whose effects the sandbox contains. `expects_sandbox_block: true` can move that prompt before the first attempt. |
| **Windows / sandbox init failure**       | Prompts because no OS sandbox can contain it. Auto-approval does not fire.   | Prompts, unless strict-mode hard-deny applies. Auto-approval does not fire.                                                          | Prompts and is treated as external. Auto-approval does not fire.                                                                                                                                                                 |
| **Auto-run disabled**                    | Prompts.                                                                     | Prompts.                                                                                                                             | Prompts.                                                                                                                                                                                                                         |

The ambiguous tier exists because short command names also appear harmlessly as paths or arguments.
Where a sandbox is active, the sandbox—not a fuzzy match—decides whether they escape. Without a
sandbox there is no containment boundary, so ambiguity must prompt, and auto-approval cannot skip
that prompt.

A hard matcher that names a program (`ssh`, `curl`, `pnpm install`, `exec`, `eval`, `git push`,
`docker run`, …) is only a signal when something runs that program. When every segment of the
shell parser's own reading that contains the word is an inert read — a read-only tool without
an option that runs a program (`rg --pre`, `fd -x`, `sort --compress-program`, an active `sed`
script), or `echo`/`printf` without `printf -v` — the word is a search pattern, file name or
printed text. The same holds for an argument to a project script (`pnpm|npm|yarn|bun run|test`,
never `exec`, `dlx` or `x`): `pnpm test -- acp-ssh-transport` hands a test filter to a script that
already runs contained on its own. The command then reports the ambiguous reason _names a network
or code-running command only as an argument_ instead: `grep -rn ssh src`,
`sed -n 1,80p services/exec/a.ts; echo ---` and `grep "pnpm install" docs/a.md` start inside an
active sandbox, and still prompt without one. Ambiguous is not `sandbox`, so deterministic
auto-approval cannot run them outside. This relaxation fails closed: the hard reason stays when the
line does not parse, when it contains command substitution (`$(…)`, backticks) or process
substitution, when a variable decides which program runs (`$x host`), when a pipe feeds an
interpreter, `xargs`, `parallel`, `source` or `eval`, or when any segment holding the word is
anything else (`grep x f; ssh host`, `bash -c "ssh host"`, `timeout 5 ssh host`, `yarn ssh`). A
variable in an operand or redirect target (`grep ssh $FILE > $TMPDIR/out`) names no program.
Destructive and privileged matchers (`sudo`, `rm -rf`, `kill -9`, `chmod 777`, `dd`) never relax.

A word found only inside a compound name in a file path operand is no signal at all:
`mkdir -p src/ssh-config`, `touch src/curl-helpers.ts` and, in a checkout at
`~/agent-pane-agent-exec`, `cd ~/agent-pane-agent-exec && pnpm test` score `sandbox`. A path
operand has a slash and only name characters; a compound name joins parts with `-` or `.`. The
word still counts as the program a segment runs, directly or behind a wrapper (`exec-foo`,
`/usr/bin/curl`, `./bin/ssh-x`, `env ./bin/ssh-x`, `timeout 5 ./a/ssh-b`), as a bare name another
command may run from PATH (`xargs ssh-copy-id`, `xargs curl-wrapper.sh`), as a bare directory
(`services/exec/a.ts`), and in a word with a space or another non-name character (an option,
`host:dir`, `$`). Quotes alone change nothing: the parser removes them first, so
`mkdir "src/ssh-config"` is a path too.

A name fragment is confirmed, never inferred from what is absent. With every such operand
blanked, the whole line must stop matching, so a mention the parser drops (a here-string, a
comment, a redirect target such as `pnpm test > .tmp/agent-exec-test/out.log`) keeps the hard
reason. A line that can run text as code confirms nothing: one with a shell, an interpreter,
`source`, `.`, `eval` or `parallel`, or with `xargs` in front of anything but a plain read
(`| xargs wc -l` is fine; `| xargs env`, a bare `| xargs` and `xargs -I{} …` are not), because a
pipeline or a written file can turn a path into a program and its arguments. An unconfirmed word
is an ordinary mention, judged by the inert-read rule above with the same fail-closed cases,
process substitution included. Limits: a program that runs its operand without being a wrapper
Copse looks through (`strace ./x/ssh-y`), or that runs code from a file without being an
interpreter (`make`), is not modelled. What it runs is an opaque workspace program, contained like
any other.

`rm` prompts inside an active sandbox as a recursive delete when it is recursive (`-r`, `-R`,
`--recursive`). A forced `rm -f` without `-r` deletes exactly what a plain `rm` does, which runs
contained, so `rm -f e2e-failure-artifacts/demo-failure.png` does too when every `rm` on the line
is run directly and names literal paths under the working directory. A forced delete still prompts
when its operands come from `xargs` or another wrapper, or name a path outside the project, a
variable or a glob (`find … | xargs rm -f`, `rm -f /elsewhere/x`, `rm -f *.log`).

`pnpm exec <command>` runs an installed command and is not itself an install or shell
`exec` signal, including with global options before `exec` (`pnpm -s exec tsc`). Its child
command still receives the normal scope checks, so downloads, opaque interpreter code, and
outside-project paths keep their existing policy. Corepack and package downloads retain their
existing gates. Package-manager global options never hide an install: `pnpm -s install`,
`npm --prefix web install` and `pnpm --filter app add` are hard-external like `pnpm install`.
Options are read on one line only, so a shell `exec` on the following line stays dynamic
execution.

Remembered local port-binding consent is keyed by the project root, shared across its
thread worktrees. The first prompt emphasizes **Allow once**, with **Allow for this project**
as an explicit secondary action. Only the project action saves consent; once and Reject save
nothing. The prompt names the project, explains future reuse, and points to
Context → Permissions → Project → Local port binding for revocation. A mixed
batch falls back to ordinary approval, with a remember checkbox only when every
request shares the exact project grant. Command execution still uses the thread's execution root and passes
the shell gate. Other projects require their own consent, and disabling the Background
tasks plugin still revokes its loopback-binding capability. Legacy worktree-root grants
are not broadened automatically; the next project-level consent can be remembered.

Newline-separated commands are inspected independently. For example, an opaque
`python3 - <<'PY'` heredoc followed by `wc -l src/a.ts` stays ambiguous and runs inside
an active sandbox: the TypeScript file belongs to `wc`, not to the interpreter.
A following script execution, download, or outside-project read still contributes
its own escalation reason. Quoted newlines and backslash line continuations remain
part of their original command's arguments.
Other package-manager `exec` commands (`npm exec`, `yarn exec`, `bun exec`) are ambiguous: they
run a project command, but npm may fetch a missing executable. They start inside an active sandbox
and ask before an outside retry only if that sandbox blocks them. Local `pnpm exec` follows the
contained `pnpm run` treatment described above. A command run through Corepack
(`corepack pnpm test`, `corepack pnpm@10.34.5 run build`) is ambiguous for the same reason: the
sandbox re-allows Corepack's cache read-only, so a pinned package manager that is already downloaded
starts contained, and one Corepack would download is blocked and asks before an outside retry.
Corepack's own `enable`, `disable`, `install`, `prepare`, `use`, `up`, `pack` and `cache` commands
write shims or package managers outside the workspace and stay hard-external. `fnm exec --using=<version> <cmd>`
is read as `<cmd>` with that Node first on `PATH`: its `exec` is fnm's subcommand, not the shell
builtin, so the command it runs decides the verdict and the harm gate inspects it. The sandbox
re-allows fnm's `node-versions` and `aliases` read-only, which `fnm exec` lists before it starts.
`eval "$(fnm env)"` still asks, as dynamic execution. `fnm env` and `fnm use` on their own start
contained, but they write multishell links under `~/.local/state`, which the sandbox does not grant:
a contained command must not write a directory that later sits on an unsandboxed `PATH`, so the
blocked write escalates like any other sandbox block. Explicit package
installs remain hard-external. The
shell `exec` builtin in command position, `find -exec`, and container `exec` remain hard-external as
dynamic execution.

A native `run_shell`, `run_background` or todo-verification command in an SSH workspace
(`docs/plans/ssh-remote-repo.md`) is spawned on the remote host, where Copse applies no sandbox. The
gate therefore judges it by the **Windows / sandbox init failure** row whatever this machine's
sandbox state, and whatever containment a caller reports. It asks the same execution-target
resolution the spawn uses (`spawnRunsOnSshTarget` in `project-sandbox/spawn.ts`), and a remote
project that cannot route over SSH counts as unsandboxed rather than local.

On macOS, ASRT's network allowlist is process-wide. Approved loopback-binding background tasks
and sandboxed ACP sessions and probes run in dedicated ASRT host processes, so their permissions
cannot widen main's allowlist for already-running contained commands. If a host cannot start or
initialize ASRT, that sandboxed operation fails rather than acquiring a scope in main or spawning
an uncontained agent. A resolved `SandboxManager.initialize()` is insufficient: main and each
isolated host check `isSandboxingEnabled()` before claiming protection. If it remains false, main
records an init failure so commands prompt, and isolated hosts stop before spawning. The overlap
gate remains for any scope held directly by main (none of the ACP or loopback task paths above):
while one is active, Copse pauses auto-run and names the holder in an approval prompt before
starting a new network-capable command. Structurally read-only
commands do not prompt because they cannot open a network connection.

### Per-command network scope

A few network commands have a destination Copse can name before they run: `git fetch`,
`ls-remote` and non-force `push` against a configured remote, `git clone` from github.com or a host
a configured remote already uses, and the `gh` read commands. `gh` writes (`pr create`, `release
create`, `gist create`, `api` with a method, field or input) never get a plan, whatever the harm
gate decides. In standard mode such a command runs
**inside** the project sandbox in its own ASRT host process (`port-binding-worker.ts`), whose
allowlist is exactly that command's hosts: the remote URL's host (the push URL for a push), or
`github.com`, `api.github.com` and `*.githubusercontent.com` for `gh`. Main's process-wide
allowlist never changes, so no other contained command can use the egress, and the host exits with
the command. This replaces the "Agent requests sandbox escape" and "Run outside sandbox?" prompts
those commands used to raise, and an auto-approved escape for them.

All of these must hold, or the command takes its ordinary path unchanged
(`scopedNetworkRunFor` in `permission-gate.ts`, `network-scoped-shell.ts`):

- standard mode, an active local sandbox, auto-run on and a trusted workspace;
- every segment of the line is one of those network shapes or a text filter (`cat`, `head`,
  `tail`, `grep`, `wc`, `uniq`, `cut`, `tr`), named bare with no wrapper or environment
  assignment. The allowlist covers the whole spawn, so `gh repo view && python3 -c …` or `git
  fetch && curl …` gets no plan: the other program would hold the same egress;
- a scope that uses GitHub's credential reaches only GitHub's hosts. An implicit-remote fetch or
  push spanning GitHub and another host takes the ordinary approval path; name a single remote
  to scope it separately. A push and a `gh` read on the same line also take the ordinary path:
  pushes preserve their pinned hook directory, while `gh` requires hooks off;
- the auto-approval classifier places every segment in a tier the user enabled. It accepts `git
  clone` only for a network-scoped run, never for an escape. `git pull` is never scoped: its merge
  checks out files, which runs the repository's filter drivers and merge hooks;
- the harm gate allows the command, so tag pushes and other release actions, `gh` writes, `gh
  gist create` and `gh api` with a method, field or input file still ask;
- every program in the line resolves on `PATH` outside the workspace and temp directories, with
  no writable directory searched before it;
- no `cd`, and the execution root's own `.git` leads to the project's common git directory.
  Repository config that names a program (`core.sshCommand`, `core.fsmonitor`, a `!` credential
  helper, any filter driver other than git-lfs's own commands, diff drivers, upload packs) or
  includes another file refuses the scope. With `extensions.worktreeConfig` on, the worktree's own
  `config.worktree` is judged the same way, but only where contained commands cannot write it: the
  primary checkout's, or a registered Copse worktree's, whose sandbox profile denies writes to that
  file. Any other linked worktree refuses. Any configured `core.hooksPath` refuses `push`, which may
  only run the repository's own `.git/hooks` (a mandatory write-deny): contained commands also
  write a thread's own scratch `$TMPDIR`, which no fixed list of roots names. `fetch`, `ls-remote`
  and `clone` run with hooks off.

That scan is advisory where the config is writable. A registered Copse worktree's shared config
and `hooks/` are write-denied, but a shared checkout's `.git/config` is not (`git push -u` and `git
branch --set-upstream-to` write it), and a contained background task could rewrite it between the
gate's read and git's own. So what holds is set at execution time, in `GIT_CONFIG_COUNT` entries
and environment that outrank every config file (`scopedNetworkEnv`): the program-running keys
internal git also switches off (`INTERNAL_GIT_CONFIG`: `core.fsmonitor`,
`core.alternateRefsCommand`, pager, auto gc and maintenance, submodule recursion),
`core.askPass`, `fetch.recurseSubmodules` and `push.recurseSubmodules` off,
`GIT_ALLOW_PROTOCOL=https:ssh` (so no `ext::`, `file://` or remote helper a `remote.*.vcs` names),
`GIT_SSH_COMMAND=/usr/bin/ssh` and `GIT_ASKPASS=/usr/bin/false`. Hooks are `/dev/null` for every
shape but a push, which gets the repository's own `.git/hooks`, passed back so a later
`core.hooksPath` edit cannot move it. `core.alternateRefsCommand` is the shell builtin `true`,
which lists no alternate refs. `gh` finds its repository by running `git`,
which must therefore resolve outside the writable roots as well. Every scoped run reads attributes
from the empty tree (`GIT_ATTR_SOURCE`), and every shape but a push also drops the global and
system config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`). A clone checks files out,
and a `filter.<name>.smudge` in the user's own config would otherwise run for any path the cloned
repository's `.gitattributes` assigns to that name; dropping the config also covers git before
2.40, which ignores `GIT_ATTR_SOURCE`. A scoped clone therefore leaves Git LFS files as pointers
and applies no `eol` attributes. Fetch, ls-remote and push read no working-tree content, so the
filter drivers in the repository's own config never run.

A remote's host only counts while its URLs match the ones Copse recorded outside the sandbox
(`remote-pins.ts`). Contained commands may write the primary checkout's `.git/config` (`git push
-u` records the upstream there), so `git remote set-url origin https://evil.example/x` would
otherwise aim the next scoped push at that host. Trusting a workspace records every remote as it
stands. A repository Copse first sees without that record has only its github.com, gitlab.com and
bitbucket.org remotes recorded, since its config may already hold a contained command's edits. A
remote added or re-pointed later is never recorded on sight: it asks until the workspace is
trusted again. A fetch or push that names a URL or an unknown remote gets no plan, and
repository `url.*.insteadOf`, `pushInsteadOf` and `http.proxy` refuse the scope, so the host the
plan names is the host git contacts.

A scoped push also checks what it would publish (`push-secret-scan.ts`). The recorded remote may
be public, and a contained command can commit a `.env` first. Before the push may skip its
prompt, Copse lists the commits reachable from HEAD or any local branch that no remote-tracking
ref of the push's remotes has, and asks if one touches a secret file (the read tier's list:
`.env*`, `.netrc`, keys, `*.pem`, credentials files) or adds a high-confidence token
(`redactSecrets`' GitHub, cloud and provider key shapes, PEM private keys). More than 500 outgoing
commits, or history git cannot read, asks too. Git runs through `internalGit`, so the checkout's
config cannot choose a program, with external diff and textconv off. Merges are diffed against
their first parent, so a file added in a merge resolution is seen, and binary files are scanned as
text.

Every one of these hosts accepts writes from anyone holding a token, so the boundary is that only
the recognised tool runs while the egress is open, not the host name. For GitHub the scoped command
gets the user's token as `GH_TOKEN`, a git credential helper scoped to `https://github.com` that
answers only from it, SSH-to-HTTPS rewrites for github.com remotes (the sandbox cannot read
`~/.ssh`), and a fresh `GH_CONFIG_DIR` in its temp directory. Every configured credential helper is
reset first, since none can reach its store from inside the sandbox. For a push the helper answers
only for the `owner/repo` paths of the remotes the gate pinned (`credential.useHttpPath`): a
contained command can rewrite `remote.*.pushurl` in a shared checkout after the gate, and git would
otherwise push the scanned commits, with the token, to another github.com repository. Other hosts
get no credentials, so a private remote elsewhere fails contained and offers the usual retry. On macOS a
line that is a single `gh` read, optionally piped through the filters above, also gets ASRT's
`enableWeakerNetworkIsolation`: the `com.apple.trustd.agent` lookup Go needs to verify TLS. trustd
fetches the AIA and OCSP URLs of any certificate it is asked to evaluate, itself and outside the
sandbox's proxy, so a program that can hand it a crafted certificate (`security verify-cert`) can
reach any host. No other program may share that line, and git plans never get the lookup. A proxy denial inside the
scoped host counts as runner evidence for that retry.

Lockfile installs are not a scoped shape yet: `.pnpmfile.cjs`, Yarn's `yarnPath` and plugins, and
source builds run repository code during the install, which would hold registry egress.

### Linked worktree recovery

A contained command in a validated linked thread worktree may update that worktree's own Git
administration plus the shared object, ref, reflog, and atomic `packed-refs.lock` /
`packed-refs.new` paths. Linux must mount the common Git directory as the atomic rename boundary
because bubblewrap ignores missing file grants; it re-binds configuration, hooks, primary checkout
metadata, and discovered sibling worktree administration read-only. Those protected paths remain
outside the writable surface on every platform.

A detached thread checkout remains usable by agent turns, file and editor operations, and terminals
only during validated Git recovery. Main must validate the persisted checkout path, Git registration,
repository identity, and base commit, and the per-worktree Git directory must contain an active Git
recovery marker. The persisted branch identity is retained while HEAD is detached. An unrelated
detached checkout remains blocked. The footer offers recovery only while nothing can write to the
checkout: not during a turn (including one waiting on approval), and not while a background task
for the thread is alive. Main computes that (`agentBusy` on the attachment inspection) and
`reattachWorktree` refuses under the same condition, so a stale or scripted call cannot race an
agent.

Recovery is the fallback; prevention comes first. In a managed thread worktree the gate refuses,
before any prompt, the commands that strand a checkout: `git rebase` (any form), `git pull
--rebase` (flag or `-c pull.rebase=…`), `git bisect start`, and `git switch|checkout --detach`.
A rebase that stops on a conflict or a failed signature leaves HEAD detached, and approving it
would only strand the thread. The refusal names the alternative (`git merge`, `git pull
--no-rebase`, `git worktree add --detach` outside the checkout) and says to ask the user to run
the command in a terminal if it is truly needed. Exits from an operation already under way
(`rebase --abort|--continue|--skip|--quit`, `bisect reset`) are never refused. Shared project
checkouts are the user's own and keep ordinary policy. Classifier: `detectCheckoutDetachingCommand`
(`packages/shell-guard/src/checkout-detach.ts`). Limits: the classifier is static, so a
bare `git pull` under a `pull.rebase` set only in a config file, a script that rebases, or an
external ACP agent's own shell is not covered; recovery stays available for those.

### Deferred-worktree threads (prototype)

In an `on-write` project a thread's first turns read the user's own checkout before it has a
worktree (see [`plans/deferred-thread-worktrees.md`](plans/deferred-thread-worktrees.md)). While
deferred, a contained `run_shell` command runs in the ordinary profile with every write at or under
the checkout removed; reads, the workspace tmp dir, agent scratch, and the no-network policy are
unchanged. There is no unsandboxed route in that state: a command the platform matrix would run
outside the sandbox (hard-external, trusted-routed, or `expects_sandbox_block`), or any command when
no sandbox is active, first allocates the thread's worktree and then follows the matrix above
there. The reactive unsandboxed retry and denial-cache escalation are not offered, and the spawn
layer refuses an unsandboxed read-only request outright.

## Apple development operations

Apple Development uses actor-specific consent. Clicking Load targets, Build, Test, Run, or Cancel
in the panel authorizes that operation and does not open another approval modal. Main resolves the
enrolled project and thread, validates the selected target, constructs fixed `xcodebuild` or
`simctl` argument arrays, or resolves a macOS executable inside the validated built app bundle.
The process runs with normal host access. The generic project sandbox is not a functional boundary
for Xcode's package resolution, caches, Keychain and signing services, CoreSimulator, devices, and
project-controlled build phases.

The agent receives the pinned XcodeBuildMCP server only while the first-party plugin is enabled and
the active local macOS project is enrolled. All upstream workflows are available. Each call passes
through the normal MCP permission gate, including its per-tool remembered grants and corroborated
read-only auto-run option; enrollment alone does not approve agent execution. XcodeBuildMCP runs
with normal host access after that gate for the same Xcode service requirements as the panel.

Panel Build, Test, and Run operations, and XcodeBuildMCP build/test/build-and-run tools, add
`-allowProvisioningUpdates`. An authorized operation may therefore contact Apple and download or
update signing profiles. Discovery and unrelated tools do not receive the flag. Panel operation
products remain in Copse-owned per-operation scratch directories, with ownership, cancellation,
duration, and log bounds enforced. A host restart invalidates the panel operation authority epoch,
so a recovered task cannot launch a second Xcode process whose predecessor may still be alive.

The native `device_hub` tool also requires an enabled Apple Development plugin and an enrolled
local macOS project. Device discovery, screenshots, app launch, and simulator input request tool
approval by default because they access host devices outside the project sandbox. Explicit tool
permission overrides apply, but read-only mode and enrollment checks still fail closed. Showing a
simulator does not enable renderer control; discrete agent input is a separate approved call.

## ACP permission requests

`respondToPermission` in `src/main/services/acp/acp-agent-service.ts` answers an external
agent's `session/request_permission`. A request **runs a command** when either:

- its kind is `execute`, with the command in `rawInput.command` or, failing that, in the title; or
- it has no kind, or ACP's catch-all `other`, and carries a `rawInput.command` string or argv
  (`acpShellCommandText`). ACP makes `kind` optional, so an agent can omit it. A structured
  `command` object is a tool's argument, not a command line.

A request that runs a command goes through the shell gate (`ensureShellCommandPermitted`), like
native `run_shell`, after the bridged-tool check (Copse re-gates those calls when they run). Only
an `execute` request runs in the agent's own shell, so only it carries the agent's sandbox claim
into the gate. An unclassified request's `command` may be an MCP tool argument (a Redis or SQL
command) that runs outside that sandbox, so it is judged as unsandboxed and never auto-runs on the
sandbox. Its
answer is never remembered, and no stored grant answers it. Remembered grants are keyed by agent
and tool kind only. One remembered command approval would therefore approve every later command of
that kind, such as `rm -rf`, before the gate classified, sandboxed or confirmed it. The grant store
also ignores and prunes `execute` grants saved by earlier versions. An `execute` request with no
command text at all gets the generic prompt without a remember option.

A remembered `other` grant still covers `other` requests that carry no `rawInput.command`, such
as an MCP tool call. A title alone does not make an `other` request a command. For such a call the
title is a label, like an MCP tool name or "Delete everything", and treating it as a command line
would send every unclassified tool call through the shell classifier. So an agent that puts a
command only in the title of a kind-less request still gets the generic prompt, which an `other`
grant can answer. Kinds the agent did classify (`read`, `edit`, `search`, `fetch`, and so on) keep
their own handling even when their input has a `command` field.

Copse answers with the agent's `allow_always` option only for a remembered grant or a ticked
remember box. A one-shot approval, including every shell-gate approval, selects `allow_once`. An
agent that offers no `allow_once` gets `cancelled`, not `allow_always`, because the agent would
otherwise remember an answer the user gave once and stop asking Copse. Agent managed thread mode
shows the agent's own request without Copse's shell classifier or remembered grants. Only its
`allow_always` rule applies there: the dialog's box selects the agent's own option.

### An agent's own sandbox escape

Copse's sandbox wraps the whole agent process, so a per-command escape the agent
offers itself cannot lift it. Claude Code's Bash `dangerouslyDisableSandbox: true`
runs the command in the same sandbox, where it fails exactly as before. The
agent cannot tell that from an ordinary sandboxed failure, so it retries (#4146).
For a Claude agent that runs under Copse's sandbox on this machine,
`acpSessionMeta` (`acp/acp-client.ts`) therefore sends Claude Code flag settings
with every `session/new`, `session/resume` and `session/load`: one Bash
`PreToolUse` command hook (`acp/acp-claude-sandbox-escape.ts`). When a call asks
for the escape, the hook exits 2 and Claude Code returns its message to the model
as the tool result. The message says the process runs inside Copse's sandbox and
names the session's own bridge tool (`mcp__copse-<nonce>__run_shell`) with
`expects_sandbox_block`, which can ask the user to approve an outside run. When the session mounted no bridge, the message says so and tells
the agent to ask the user instead.

The hook only refuses. It runs inside the agent's sandbox, lets nothing run that
would not otherwise run, and leaves calls without the escape untouched. Claude
Code's `sandbox.allowUnsandboxedCommands: false` is not used because it ignores
the parameter silently. The sandbox prompt note says the same for every sandboxed
agent. Agent managed thread mode, unsandboxed and SSH agents get no hook: there
the agent's own escape is real or Copse has no sandbox to explain.

## ACP MCP mediation

The Codex ACP preset allows the macOS `com.apple.trustd.agent` service for TLS
certificate verification. Without it, allowlisted ChatGPT requests fail during
workspace-routing discovery. This is a per-process seatbelt permission, carried
through both model probes and session hosts; ordinary shell commands and other
agents do not inherit it. Filesystem restrictions and the destination allowlist
remain in place. The trust service can make its own network requests outside the
domain proxy, so this is an explicit, narrow exception to network isolation, not
a general default. Custom ACP sandbox overrides can select `allowMacOsTrustd`;
the flag has no effect on other operating systems.

Configured MCP servers are never handed directly to an external ACP agent. Direct forwarding lets
the agent call a server without a host callback, which would bypass Copse's hooks, read-only mode,
and per-tool permission policy. Copse instead advertises the connected server's registered
`mcp__...` tools through its authenticated native-tool HTTP bridge. Each call returns through
`ToolRegistry` and the normal permission gate before cache lookup or handler execution.

An ACP agent that does not advertise MCP-over-HTTP support mounts the same bridge through a stdio
relay (`acp-bridge-stdio-relay.ts`). The agent spawns the relay under Copse's own executable
(`ELECTRON_RUN_AS_NODE=1`), and the relay forwards each JSON-RPC message unchanged to the bridge's
loopback URL with its bearer token, which reach it only through its environment, never its
arguments. The relay refuses any target that is not `http:` on a loopback host. Every relayed call
is re-gated exactly like an http one, and raw server configs are still never forwarded: ACP
provides no per-call host enforcement point for a stdio or HTTP MCP server the external agent
mounts itself. Offering the relay adds read-only sandbox grants for the agent: the Electron
runtime, the relay script and the `package.json` beside it, and only alongside the loopback grant
the bridge already needs. It adds no write grants. An agent that never lists the relay's tools
within the mount window is told so in its prompt. Unlike an http agent that never mounts, it gets
no thread notice, because before the relay such an agent was offered nothing and showed none; an
agent that reports the relay failed to start still gets the notice.

Because every bridged call is re-gated there, the agent's own ACP permission request for one only
duplicates that gate. Copse approves the ACP-layer request only when **adapter-authored provenance**
on the request itself names a tool of this session's own bridge, under the bridge's exact server
name, and the bridge serves that tool. Each bridge is mounted as `copse-<nonce>`, eight random
lowercase letters or digits (`newBridgeServerName`, `acp/acp-bridge-name.ts`), never as the bare
`copse`: an MCP config the agent reads for itself (`~/.claude.json`, a repository's `.mcp.json`,
a plugin manifest) can define a server named `copse`, and its tools would otherwise carry the same
adapter-authored names (#4125). A server named `copse`, or any other nonce, never matches.
Provenance comes from:

- the adapter's structured tool name (`_meta.claudeCode.toolName`, or a qualified ACP `name`);
- a title in one of the literal observed shapes, where `<server>` is the session's exact bridge
  name: `<server>-<tool>: <tool>`, `mcp__<server>__<tool>` or `mcp.<server>.<tool>`. Separators
  are fixed, the tool name is ASCII and spelled exactly as offered, and nothing is unwrapped or
  case-folded first. A looser grammar reads shell text as a tool: `copse=;. ./run_shell` sources
  `./run_shell`.

The agent's earlier reports of the same `toolCallId` can veto the request's claim but never stand
in for one: every claim must agree. A request whose kind is `execute`, `edit`, `delete` or `move`, or that carries a command line (`acpShellCommandText`, as for an unclassified request with `rawInput.command`),
is never delegated on titles alone. Absent, unknown, conflicting or title-only provenance for those
kinds, or a session without a mounted bridge, keeps the ordinary ACP path. Each delegation records
an `acp` `allowed` decision under the turn's own project and thread.
See [`plans/acp-tool-provenance.md`](plans/acp-tool-provenance.md).

## ACP client terminals

An ACP agent that delegates a command through `terminal/create` (issue #623; see
[ACP agents](acp-agents.md#client-terminals)) gets no authority of its own: the
request becomes exactly one `run_shell` call through `ToolRegistry`, under the
owning turn's thread identity and execution context, as a bridged `run_shell`
call would. The permission gate, per-tool overrides, hooks, read-only mode, the
platform matrix above, Guarded YOLO, the expected-block and reactive
unsandboxed-retry prompts and the denial cache therefore apply unchanged, and the
command's text is what the gate judges and the prompt shows. `env` and `cwd` are
rendered into that text (`export` lines and a `cd` into a workspace
subdirectory); a `cwd` outside the execution root is refused, never run
elsewhere. A request that arrives with no turn bound is refused, as a bridged call
is. For a sandboxed agent the command shares the agent's network scope, as bridged
shell calls do.

Terminals are offered only alongside the native bridge for a local agent, never
to an agent on an SSH host or on Windows. Copse does not auto-approve an agent's
own `execute` permission request because terminals are advertised: the agent may
still use its private shell, which only the spawn-time seatbelt contains.
Implementation: `acp/acp-terminals.ts` (ACP side) and
`AcpNativeBridge.runShellCommand` (turn binding); per-call output and exit
reach the terminal through `runWithShellRunObserver` in
`exec/shell-output-context.ts`.

## SSH workspaces

On an SSH workspace (`docs/plans/ssh-remote-repo.md`) commands, git, search and files run on the
remote host, outside any local OS sandbox; Copse applies no sandbox on the remote host. The local
main process keeps every decision: the permission gate, approval dialogs, the diff queue and write
approvals run on the desktop whatever host the bytes land on. User-authored `ssh`/`scp`/`rsync`
stay hard-external; the SSH transport is injected below command routing, so classification still
reads the original command.

- **Integrated terminals** targeting SSH always ask first (“Open remote terminal?”), and the
  approval cannot be remembered. A shell Copse adds on its own (a new thread or worktree while the
  Shells pane is open, or the pane restored at launch) waits for a click or keypress before it
  spawns and asks, so the prompt only follows a user action. An explicit local console, such as the Usage panel’s sign-in
  action, runs at local home and follows the local terminal permission contract even while the
  active project targets SSH. Agent reauthentication still selects the agent’s host.
- **Remote ACP agents** (`acpOverSshEnabled`, off by default; [plan](plans/acp-over-ssh.md)) are
  treated as **unsandboxed** whenever the agent's working directory resolves to an SSH target,
  even when the local project sandbox is active. The Windows / sandbox-init-failure row of the
  platform matrix applies to them: read/search requests, Codex code-mode cells, ambiguous commands
  and opaque interpreter scripts prompt, deterministic auto-approval does not fire, and Claude
  presets keep their own prompting mode rather than `acceptEdits`. Such an agent is not offered
  Copse's loopback native-tool bridge or its token, so bridged-provenance auto-approval does not
  apply either. Configured agent `env` reaches the host only after a consent prompt, over stdin; a
  missing curated adapter is installed only after an approval that names the host and the pinned
  `package@version`. Remembered ACP tool-kind approvals are scoped to the configured SSH host;
  an approval on one host never authorizes the same agent on another. No host remembers an
  approval for a request that runs a command.
- **Native `run_shell`, `run_background` and todo-verification commands** use the actual
  execution target to determine containment. `commandRunsSandboxed` rejects a local sandbox
  claim when `spawnRunsOnSshTarget` resolves remote execution. The unsandboxed platform policy
  therefore applies even when the local sandbox is active: ordinary commands prompt, and
  deterministic shape auto-approval and sandbox replay leases do not apply. Explicit trusted
  commands and Guarded YOLO remain separate policies; neither confines the remote account.

> **Review:** this section records a security contract. A change to it needs sign-off from a
> named human security reviewer before merge.

## Shared Run app workflow

The titlebar/project-menu **Run app…** flow is available for detected local Apple and Android
projects independently of agent-plugin enrollment. Opening the picker authorizes loading the project
configuration (including Gradle configuration or Xcode metadata). Clicking Build, Test, or Run
authorizes the selected workflow and its project-controlled build scripts with normal host access.
The main process resolves the selected project/thread checkout and validates the discovered app,
variant, and device. It never receives arbitrary command lines from the renderer. This workflow does
not enable agent plugins or create remembered agent-tool permissions.

The shared Apple picker defaults signing-profile updates off. Its explicit per-run checkbox adds
`-allowProvisioningUpdates` only to that operation; the existing Apple plugin/MCP behavior described
above is preserved. Creating a device uses an installed runtime. Downloading an iOS runtime or an
Android system image is a separate labeled action. Android license agreements are not silently
accepted. External setup links open only the fixed Xcode/Android Studio destinations.

Operations have a duration bound and cancellable process trees. Logs are bounded; interrupted
operations are reported after restart and never replayed. A user-run local simulator/emulator opens
in Desktop with control enabled, scoped to the same project/thread. Agent-originated presentation
and remote desktops retain explicit view-only control. Closing Desktop leaves the device running;
Stop app targets only the app session launched by that workflow.

## Strict mode and expected blocks

Direct project executables (including `./node_modules/.bin/tsc`) and local scripts run
inside an active OS sandbox when auto-run is enabled. Opaque contents alone do not
establish that the sandbox would block execution. Other network/outside-path signals
and destructive-command checks still apply. Without containment or auto-run, approval
is required. Guarded YOLO's bounded script-content harm scan remains a separate check;
reading a script is not proof that it is safe or permission to escape containment.

A single direct literal `ln -s`, `ln -sf` or `ln -sfn` (including separate `-s`, `-f`
and `-n` flags) stays contained when both its actual link destination and target resolve
inside the workspace. Relative targets are anchored at the link's parent, including when
the destination is an existing directory. Existing parent and target symlinks are resolved
before judging containment; `-n` replaces a final directory symlink instead of following it.
An explicit `--` before both operands permits literal dash-leading filenames. Unsupported
option positions receive no containment waiver. Compounds, redirects, expansions and other flags
retain conservative path classification. Trailing `/` or `/.` on the destination also keeps that
treatment.

`safetyExternalDenyThreshold` defaults to `1` (off). At a lower threshold, a command is hard-denied
only when both conditions hold:

1. the classifier is at least that confident the command is external; and
2. deterministic analysis reports a destructive signal in `dangerousInSandboxReasons`.

Strict mode never denies a merely external command. Without the destructive signal it is surfaced
for approval.

An agent may pass `expects_sandbox_block: true` to `run_shell` when an ambiguous command is expected
to need network or outside-workspace access. This only advances the same unsandboxed-retry prompt:

- a hard-external command already prompts and runs outside;
- a sandbox-contained command ignores the hint and must earn escalation through a verified block;
- declining the advanced prompt runs the command in the sandbox without prompting again on failure.

When the command is bounded opaque local execution — its only reasons are a project script or
executable, with no network, outside-path, destructive or install signal — the advanced prompt
also offers a ten-retry, two-hour outside-sandbox grant. Its label explains exact-command
scope, Stop revocation and the risk of changed scripts. Ticking it leases that
exact command line, byte for byte, to the current human turn tree in this thread and execution
root, so an agent rerunning the same browser demo or harness after each fix is not asked again.
Any other command, a changed command, another turn tree or another thread asks again. The same
outside-sandbox lease, with the same bounds, is offered when a verified sandbox block escalates.
A block recognised only from command output, or a forced ask, never offers or spends it.

The prompt is titled “Agent requests sandbox escape” and describes this as the agent's
expectation, not a confirmed sandbox failure. A cached denial instead retains “Run outside
sandbox?” and states that a previous denial was recorded, without attributing a new request
to the agent. Approval authorizes one outside execution; rejection keeps the contained attempt.

A verified block is a non-zero exit plus at least one denial the sandbox itself reported for that
attempt. Two producers fill that store. On macOS, ASRT's log monitor (started with the project
sandbox) reads each seatbelt denial from the unified log and attributes it to the attempt by a
per-attempt id baked into the profile, so an earlier run of the same command never counts. The
monitor pairs each denial with the tag line that follows it only when that tag ends in the launch's
random suffix, which no sandboxed process can read, so a denied path holding a forged `Sandbox:` or
tag line never becomes a violation of its own. On every platform, ASRT's network proxy also records
each refused connection (`deny network-outbound host:port`) for the attempt, so a network block
verifies on Linux too. A denial can reach that store a few milliseconds after the process closes, so
a failed `run_shell` attempt with none yet waits up to 200 ms for one, ending as soon as one arrives.
Only refused writes and refused network connections count. Every sandboxed process also trips
incidental denials such as `sysctl-read kern.iossupportversion`, and a refused read (a credential,
say) is the policy working, not a block that running outside should fix, so neither offers a retry:
the contained attempt's failure is the answer. A typical verified block is `git init` in a folder
that is not yet a repository, because the sandbox protects `.git`. Linux does not start the
runtime's seccomp observer yet, so there a file block can only be verified by the denial signatures
below.

A verified block's retry outside asks a person, with one exception. Guarded YOLO never answers it:
the denial shows what the command tried to reach, and outside the sandbox nothing contains the rest
of what it does. Deterministic shell auto-approval judges the command's shape, not what the sandbox
refused, so it may answer a verified block only when every denial was a refused network connection
(from the seatbelt or the proxy) and the command is a read-tier shape: a `git fetch origin` blocked
from the network is the reach its shape is rated for. A local-write or remote-write shape asks even
when its configured level allows it, because outside the sandbox the repository hooks it runs
(`git commit`'s, say) are no longer contained. Any file denial, a refused read included, or a
denial in another shape always asks, because a read-tier `grep` can reach a protected credential
through a workspace symlink. Guarded YOLO, or a matching auto-approval tier, answers the retry
without these limits only when the sandbox wrapper failed to start the command at all, because then
the sandbox refused nothing and the command is judged as if it had never been sandboxed.

Some sandboxed failures come from a broker or helper that does not increment the OS sandbox's
violation counter. After a non-zero attempt, `run_shell` may recognise the bounded denial signatures
for a Git network read, GitHub CLI config access, a GitHub write refused by the [credential broker's](#brokered-github-credentials-experimental) read-only grant, or a package install unable to download from inside the sandbox and offer the
same one-time unsandboxed retry. Command output is untrusted evidence: a signature can open that
approval prompt, but cannot approve the retry: neither Guarded YOLO nor the deterministic shell
auto-approval classifier may answer it. An unattended container may retry either kind inside the
same disposable guest because that does not escape to the host. Reactive elevation is only available
when the failed attempt actually ran inside the project sandbox; an attempt already routed or
approved outside is never repeated under a misleading second “outside the sandbox” retry.

A recognised denial is remembered in memory for that exact operation and thread only after its
escalation was approved; declining leaves no cache entry. A later matching operation can move the
same approval question before the sandboxed probe; it does not authorize the command, persist across
app restarts, or generalise from (for example) `git fetch` to `git push`. The operation is read from
the parsed command, after wrapper unwrapping, never from raw text: `grep -rn "git fetch" docs` or
`echo git push` runs no git and is never matched to a cached `git fetch`/`git push` denial. Because the cache originated
in forgeable command output, Guarded YOLO and deterministic shell auto-approval must still show that
question; only an unattended container may advance it without a person while staying inside the same
guest.

### Background tasks

Background starts use the same approved command routing as `run_shell`. A command approved for
outside execution, or covered by an eligible trusted-command grant, runs outside the sandbox in
standard mode too. Trusted-command routing follows `run_background`'s own per-tool setting in the
permission gate and the runner alike: Always ask on `run_shell` alone changes neither where a
background task runs nor how the gate records and, under Guarded YOLO, screens it. An eligible
outside-read command instead receives the same per-spawn read overlay as `run_shell`; its named
paths become readable without granting writes or network. Separately approved loopback binding
composes with that read overlay. Foreground and background installs share package-firewall
preparation and JavaScript lifecycle-script suppression under the existing safe-install setting; a
missing proxy launcher refuses the install before spawning.

Background starts accept `expects_sandbox_block` for ambiguous commands. The escape always asks
afresh and authorizes that one attempt; declining runs contained and suppresses a second retry
request for that attempt. Fully local commands ignore the hint, while hard-external commands
retain their ordinary gate.

A failed contained background task with per-attempt runner violations or a bounded denial
signature can be retried explicitly: `action: start`, the exact same command and `retry_of` set
to the failed task id. The agent must inspect partial effects first. This always requires fresh
one-shot outside consent, including in Guarded YOLO; forgeable output cannot approve an escape.
Neither prompt offers an “Always allow” trusted-command grant, a replay lease or a standing read
grant, so a command that prints a denial signature cannot turn one approval into later unprompted
escapes.
The owner, command, execution root and failed status are rechecked after approval. Only one
retry may claim an original attempt, and the retry gets a new task id and its own completion
lifecycle. Running, successful, cancelled, timed-out, already outside, remote and adopted tasks
are ineligible. Background failures never restart automatically and add no continuation wake.
The foreground denial cache and replay leases do not apply to background retries.

## Host-side read tools

`gh` through `run_shell` is an ambiguous “may reach” command: it starts in the network-less project
sandbox, fails, and then asks for an unsandboxed retry. `gh api graphql` and `gh api -f …` always
prompt via the harm gate, and the exact-operation denial cache means each differently-worded query
prompts again. `git fetch origin <branch>` fails in the sandbox the same way. Two registered tools
cover these reads without a prompt. Both are in `HOST_NETWORK_READ_TOOLS`
(`permission-policy.ts`): they auto-run, an explicit per-tool **Ask** still prompts and **Block**
still blocks. They are not in the read-only run allowlist, are excluded from unattended container
guests, and are bridged to ACP agents. Their read-only guarantee comes from Copse constructing the
request, not from a reduced credential; no new token is introduced.

**`gh_api_read`** is registered with the other `gh` read tools and hidden whenever `gh` is
unavailable or unauthenticated. It runs `gh` on the host without a shell, using the user's
existing `gh` login exactly as `gh_pr_view` does, so it can read **any repository, organisation or
user data that login can read**, not only the current project. The agent supplies an `endpoint` or
a `graphql` document, optional `variables`, `jq` and `paginate`; nothing else (the schema is
strict, so `method`, `headers`, `hostname` or flags are rejected).

- REST: Copse runs `gh api --method GET --include [--jq=…] -- <endpoint>`. The endpoint must be a
  relative API path with an optional query string: no scheme, host, `//`, leading `-`, `.`/`..`
  segments (also percent-encoded), whitespace, control characters, `\` or `#`, and not `graphql`.
- GraphQL: the document is parsed with the reference `graphql` package and must hold exactly one
  operation, of type `query`, plus any fragments. Mutations and subscriptions (named, anonymous or
  aliased), several operations, schema definitions and unparsable documents are refused before
  anything is sent. Copse sends `{query, variables}` as the request body on stdin
  (`gh api graphql --input -`), so variable values cannot become flags.
- `jq` is passed as one `--jq=` argument. `gh` evaluates it with gojq, whose `env`/`$ENV` expose
  the `gh` process environment (including a forwarded `GH_TOKEN`), so those and module
  `import`/`include` are refused.
- Output after `jq` is capped at `GH_API_READ_MAX_OUTPUT_BYTES` (256 KiB), truncated on a UTF-8
  boundary with a notice to narrow the query. `paginate` follows REST `Link: rel="next"` headers
  (keeping only the link's path, never its host) or the first GraphQL `pageInfo` (the query must
  declare `$endCursor`), and stops after 10 pages with a notice naming where to resume. The whole
  call has a 60 s budget.

**`git_fetch`** is a core tool, unavailable in SSH workspaces. The agent names branches on origin
and/or `refs/pull/<n>/head` (at most 20). Copse validates each as a plain branch name (no
refspec, `refs/` path, remote, URL, option, `..`, `@{`, `~^:?*[\`, whitespace or control
characters) and maps it to a fixed destination: `refs/heads/<b>` → `refs/remotes/origin/<b>`, and
`refs/pull/<n>/head` → `refs/remotes/origin/pr/<n>`. A branch that is literally named `pr/<n>` shares
that destination: a call naming both is refused, and separate calls overwrite each other. The fetch reuses the background default-branch fetch
([threat model](threat-model.md#background-default-branch-fetch)): only an `http(s)://`, `ssh://` or
`user@host:` `remote.origin.url` is accepted; the network step runs on the host in a fresh,
per-call Copse scratch repository that never reads the project's `.git/config`; and a sandboxed,
local-only fetch copies the tips into the project. Local branches, HEAD, the index and the working
tree never change. The result lists each destination ref with its SHA. Any other origin returns a
message pointing at `run_shell git fetch`.

`backgroundDefaultBranchFetch` (Settings → Permissions → Upstream updates) does **not** govern
`git_fetch`. That setting controls Copse's own unattended hourly/allocation fetches; `git_fetch` is
an agent-requested action, governed like any tool by its per-tool permission (set it to Ask or
Block to require approval or disable it).

Unattended default-branch refresh uses a cache-only askpass lease: it reuses answers
the person remembered in Copse, but never opens or waits for an authentication or
host-trust dialog. Missing credentials leave the cached tip unchanged and report
the failed refresh, with URL userinfo removed from the background warning.
Existing configured helpers and SSH agents can still refresh it.
When the session cache has no remembered answers, SSH uses batch mode and skips
password and keyboard-interactive prompts. A warm cache enables the trusted
helper with one prompt attempt per authentication method; it does not prove a
matching answer for this destination. Missing or stale answers can still be
submitted, and keyboard-interactive may request several answers in one attempt.
Failed background Git commands and expired askpass leases retire only the
current session answers actually served to that invocation. This is conservative:
a later Git error can evict a credential even after successful authentication.
Explicit `git_fetch` and foreground push keep their normal authentication path;
the background-only interaction policy adds no network or shell approval grant.

## Brokered GitHub credentials (experimental)

Settings → Experimental → **Brokered GitHub credentials** (`githubCredentialBrokerEnabled`, off by
default) changes how agent shell commands and background tasks on this computer receive GitHub
authority ([plan R2](plans/execution-runtime-security.md#r2--brokered-local-egress-and-credentials)).
While it is on, an in-turn local `run_shell` / `run_background` child never receives `GH_TOKEN`,
`GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN` or `GITHUB_ENTERPRISE_TOKEN`, whether they come from Copse's
own environment or a caller overlay. A contained child that can reach the broker instead gets
one grant: a private `GH_CONFIG_DIR` under `~/.copse/run/` whose `http_unix_socket` points at a
socket for that execution alone, plus a random capability as `GH_TOKEN`. No sandbox profile
grants writes there, so one contained command cannot move or replace another execution's grant. `gh` sends its
requests over that socket. The broker in the main process attaches the user's github.com login
(`GH_TOKEN`, then `GITHUB_TOKEN`, then `gh auth token --hostname github.com`; never an Enterprise
token) and replays the request to `https://api.github.com`.

- **Who gets a grant.** Only a contained command, and every grant is read-only: GET or HEAD plus
  a GraphQL `query` POST. The broker itself refuses to issue one for any other profile. A
  contained command gets it only while `gh_api_read` itself would run without a prompt:
  `gh` is available, the tool's per-tool permission is neither Ask nor Block, and no draft plan or
  read-only run withholds it. Otherwise the contained command loses the raw tokens and gets no
  grant. The read authority is not limited to the agent's own `gh` call: every process the
  contained command starts (a test runner, a package script, a hook) can use the grant until the
  command exits. Each request re-checks the setting and `gh_api_read`'s per-tool permission, so
  turning the setting off or setting the tool to Ask or Block withdraws every live grant at once.
  Requests must be plain REST paths, checked as `gh_api_read` checks its endpoint (no `.` or `..`
  segments), and a `gh auth token` lookup is reused for at most 30 seconds, so a `gh auth logout`
  reaches the broker too. The broker relays at most 16 MiB of decoded response per request and
  answers 502 above that, and serves at most 16 requests at once across all grants (429 beyond). It aborts an upstream request that takes longer than 60 seconds (504), and releasing a grant aborts that grant's requests still in flight, so a stalled upstream cannot hold a slot. A request keeps its slot until the client has taken the relayed body, and a client that has not taken it within 60 seconds is disconnected, so a command that stops reading cannot queue response after response in Copse. An automation run's commands get no grant at all
  ([decision 11](plans/execution-runtime-security.md#binding-decisions)); they still lose the raw
  tokens. Neither does a contained background task that binds a port: it runs in its own host
  process, which drops the raw token variables from its own environment and the task's.
- **A command approved outside the sandbox is not brokered.** It runs with the account's normal
  GitHub access, the same as with the setting off: it gets no grant and keeps the real `gh` config
  directory, so `gh` uses its own on-disk login (`gh auth login`). That keeps working what a grant
  would break: `gh` following a redirect to `codeload.github.com` or `*.githubusercontent.com`
  (run logs, release and archive downloads) and `gh auth git-credential` for `git` over HTTPS. It
  still loses the four raw token variables, so where one of them is the account's only GitHub
  login, such a command has none.
- **Refusals.** Any `Host` other than `api.github.com`, a missing or foreign capability, an expired
  or released grant (one hour, or the process's exit), any method but GET or HEAD (decided
  before any body is read), GraphQL other than a query in a POST body, more
  than 16 requests in flight on one grant (429), a request whose headers and body take longer than
  30 seconds (408), and an oversized body. The broker never follows a redirect, so the credential
  is never sent to a redirect target. It drops `content-encoding` and method-override request
  headers, so GitHub receives the body and method the broker checked.
- **A contained write still offers the retry.** A contained `gh` write gets the broker's 403, which
  the OS sandbox never sees. Its output matches a [denial signature](#strict-mode-and-expected-blocks),
  so the shell tool offers the usual prompt to run the command outside the sandbox, where it is not
  brokered.
- **Audit.** `execution-grant`, `credential-use` (method, host, status, byte counts) and
  `network-access` (`blocked`) decision lines, bound to the turn's principal. Each grant writes
  the first 20 `credential-use` and 20 `network-access` lines, then only counts them, and one
  summary line per kind gives the count when the grant ends. They name the credential by the
  opaque reference `github:user-login`; neither the token nor the capability is recorded.
- **Where it applies.** A contained command reaches the grant's socket only on macOS, where
  Seatbelt admits that one socket path. On Linux, bubblewrap's seccomp filter refuses every
  AF_UNIX socket, so a contained command gets no grant. It still loses the raw token, and it had
  no network anyway.
- **Separate turn processes:** the experimental turn worker/resident turn host and the headless
  agent host do not register this broker. Their contained commands fail closed with no grant;
  general credential sanitation still applies. These processes need their own reviewed broker
  registration before they can use this feature.
- **Limits.** The setting contains nothing outside the sandbox: such a command reaches other
  origins directly and uses `~/.config/gh` itself. It removes the raw token variables from that
  command's environment, not the login from the host. Inside the sandbox, `git` over HTTPS and
  `gh auth git-credential` are not brokered. Interactive terminals, SSH workspaces and ACP agents
  are not brokered at all.

## Read access outside the project

A command that only reads fully-accounted-for paths outside the project receives the narrower
“Allow read access outside of the project?” question. The prompt lists every requested path and
warns that a directory can contain sensitive files. Its primary action grants reads of those
specific paths for the remainder of the thread, in memory only: an approved file covers only that
file, while an approved directory covers its descendants. A later command that names any other
outside path asks again. A descendant is covered only when every segment of its path is literal:
a token the shell would expand (braces, `*`/`?`/`[` globs, `$`, backticks, quotes, backslashes,
`~` past the start, extglob parentheses) asks again, because `dir/{..,sub}/x` sits under `dir` as
text but reads `dir/../x`. Repeating the exact approved token is still covered.

A path token containing a `..` segment is ineligible for this narrower read question, even if
lexically resolving it appears to stay within an approved directory. The kernel follows a symlink
before applying `..`, while a text-only `path.resolve` would erase the link. Such commands use the
ordinary shell approval route; the read overlay also rejects a raw target with a parent segment.

The approved root is identity-pinned while it exists: replacing a granted file or directory, or
retargeting a granted symlink, revokes that grant and asks again. Before reusing a directory grant,
Copse resolves the requested path (including existing ancestors of a missing leaf) and checks that
its destination stays within the approved root and does not name a credential target. A symlink
inside the directory that leads outside it therefore cannot reuse the grant. A new narrow approval
also checks the resolved destination and shows it in the prompt when it differs from the named path;
a link to a credential store, home root or filesystem root cannot receive a narrow grant. For a
standing grant, the per-spawn overlay allows only the pinned canonical destination. If the link
changes after the gate checks it, the new destination remains outside that overlay. A one-command
approval has no pinned standing identity, so a linked target fails closed inside the sandbox; the
agent can retry with its canonical path and seek approval there. A failure under either kind of
read-only approval cannot trigger an outside-sandbox retry, including in Guarded YOLO mode.

Reads under macOS's per-user temp directory (`getconf DARWIN_USER_TEMP_DIR`, `/var/folders/…/T`)
skip the question: the seatbelt already lets every command read there, so the gate records a
`user-temp-read` decision and allows the command. A leading `NAME=/literal/path;` assignment is
folded into later `$NAME` references before analysis (shell-behaviour variables such as `PATH` are
never folded), and a `<` input redirect counts as a read of its target, so `tr … < "$L"` is
classified by the file it opens.

The grant authorizes no command by itself. `read-outside-project.ts` re-analyzes every later command
and must prove it is a plain read through a fail-closed allow-list. An unknown command head, write
flag, redirect, environment variable, or privilege wrapper falls back to the ordinary prompt; the
whole wrapper chain counts, so `nohup env …` is refused like `env …`. Another user's home
(`~name/…`) and `~+`/`~-` are never resolved into a grant target.
Shell-builtin assignment forms such as `printf -v` also fall back: they can change `PATH` and
replace a later reader without containing a leading `NAME=value` token.
Credential targets (`.env*`, `*.pem`, `~/.ssh`, `~/.aws`, `.netrc`, `.config/gh`, and similar) and
paths as broad as `~` or `/` are never eligible.
The Copse LAN certificate and device directory (`<COPSE_DIR>/lan`, normally
`~/.copse/lan`) and its ancestors are also ineligible for a standing read
grant; a directory read of the whole profile must not sweep in its CA key.

The proof follows a `cd` to an absolute or home-relative directory when it runs in sequence (`&&`
or `;`), not in a pipeline, subshell, background job, or after `||`. Later relative operands
resolve against that directory; every operand after it is treated as a path, so
`cd ~/other && cat .env` meets the credential rules; a command with no operand, and any `git`
command, reads the directory itself. `cd` alone, `cd -`, and relative targets stay ineligible. A
`sed` is a read only in the filter shape the read tier already admits (no `-i`, no `-f`, no
`r`/`w`/`e` command), and its script is not a path. The Guarded YOLO harm gate carries the same
`cd` forward, so `cd ~/.ssh && cat id_rsa` is refused like `cat ~/.ssh/id_rsa`.

This applies on every platform. Off macOS/Linux there is no seatbelt/bubblewrap to leave, but the
access is still outside the project and requires the same narrowly reasoned permission. After
approval, the command reads the path on the host because no OS sandbox exists to confine that read
or prevent it from following links beyond an approved directory.

The in-memory grant disappears on restart. The decision record does not: an answer appends a
`decision` spine event at `scope: external-read`, including the paths and whether the grant was
remembered. Each later allowed command records a verdict sourced to `read-outside-grant`.

## Sandbox read access

Settings → Permissions → **Sandbox read access** lists the folders outside the project that a
sandboxed command may read without asking. Every group is read-only: nothing here adds an
`allowWrite` entry or network access. Two consumers agree on the same roots, exactly as they do for
an invoked skill's directory: the seatbelt overlay (`workspaceSandboxOverlay`) adds each root under
home to `allowRead`, and the shell-scope classifier (`shell-guard-environment.ts`) lists every root
as a standing read root (`ShellScopeEnvironment.standingReadRoots`). Unlike the chat store and skill
roots, which count only for structurally read-only commands, a path under a standing root is
contained whatever role it plays: the program being run
(`~/.local/share/fnm/node-versions/v24/installation/bin/node --version`), a value assigned to a
variable (`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift --version`), or an operand
of any command (`plutil -p /Applications/Xcode.app/Contents/Info.plist`). It never counts as a
redirect target, nor anywhere on a line that runs a file-writing command (`cp`, `mv`, `rm`, `touch`,
`mkdir`, `ln`, `tee`, `rsync`, `tar`, `sed -i`, …), a git subcommand that is not a read
(`git -C ~/code/sibling commit`), a `gh` command that is not a read (`gh release create`), or release
work from `release-actions.ts` (`sign_update`, `make ship-release`, a tag push, a secret fed in
through `<`), nor on a line with a dangerous-in-sandbox reason. The sandbox would only block those
steps and offer a retry outside, so the line keeps its outside-path reason and asks first. A
credential path inside a root never counts.

| Group (setting)                                                   | Default | What it covers                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Toolchains and SDKs (`sandboxReadToolchains`)                     | on      | `/Applications/Xcode*.app`, `/Library/Developer/CommandLineTools`, Homebrew (`/opt/homebrew`, `/usr/local/Homebrew`, `/usr/local/Cellar`, linuxbrew, `$HOMEBREW_PREFIX`), `$DEVELOPER_DIR`, and installs under nvm, fnm, Volta, asdf, mise, rbenv, pyenv, uv, bun, cargo and rustup |
| Package caches and build logs (`sandboxReadCaches`)               | on      | npm `_cacache`/`_logs`, the pnpm store, Yarn, pip, uv, Cargo `registry`/`git`, the Go module and build caches, Gradle, Maven and CocoaPods (not Xcode DerivedData or crash reports, which hold every project's build products and process data)                                     |
| Folders you approved for a project (`sandboxReadApprovedFolders`) | on      | Folders remembered per project from the read prompt (below)                                                                                                                                                                                                                         |
| Workspace only (`sandboxReadWorkspaceOnly`)                       | off     | Lockdown: every group above is off whatever its own switch says                                                                                                                                                                                                                     |

Roots are resolved from `project-sandbox/sandbox-read-access.ts` and pass the toolchain read guard
(`toolchain-read-guard.ts`): only existing directories count, and one that is home, an ancestor of
home, or that contains or sits inside a credential store (`~/.npmrc`, `~/.ssh`, `~/Library/Keychains`,
`~/.copse`, `$CARGO_HOME/credentials.toml`, …) is dropped. Roots outside home were already readable
inside the sandbox, which denies only home; for them the change is that a read stops prompting.
Workspace only does not deny system folders such as `/usr`, which a contained command still needs.
The existing grants that let a contained command start Node, Rust, Corepack, fnm, pyenv, uv and bun
(`resolveNodeToolchainAllowRead` and its siblings) are unaffected by these switches.

**Folders approved for a project.** The read prompt's primary action stays **Allow reads for this
chat**. When every target of a read-outside-the-project command is an existing directory the guard
accepts (never a known browser, mail or keyring profile folder listed in `HOME_CREDENTIAL_PATHS`,
such as `~/.mozilla`, Chrome's profile folder, `~/.thunderbird`, `~/Library/Mail`,
`~/.local/share/keyrings` or KDE's wallet folder, the last two also under a relocated
`$XDG_DATA_HOME`), outside Copse's own profile folder (`~/.copse` or `$COPSE_DIR`), and the project
holds fewer than 64 folders, the prompt also shows an unticked box, **Keep this folder readable in
every chat in this project**. Approving with it ticked stores the folder's canonical path under
`sandboxReadProjectFolders`, keyed by project root like remembered port binding, so every thread of
that project reads it from then on, across restarts, and no other project does. It grants only the
project folder, not also a chat grant, so removing the folder in Settings or turning on Workspace only
stops every thread at once, the one that approved it included. Files, globs and folders the guard
refuses get no box; nor does any approval while the group is off. A stored folder whose realpath has
moved, or that now covers a credential store, is skipped until approved again; it is never
re-resolved to its new target. The renderer can remove a folder (`settings:revoke-sandbox-read-folder`)
but never add one. A chat's own grants (the primary action) still last for that chat under Workspace
only.

Inside an approved folder the overlay denies credential names: `.env`, `.env.*`, the key and
keystore suffixes (`.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, `.asc`, `.p8`),
`id_*`, `*secret*`, `*credential*`, `.npmrc`, `.netrc` and the other `SENSITIVE_BASENAMES`, browser and
keyring stores (`logins.json`, `key4.db`, `cookies.sqlite`, `Login Data`, `Cookies`, `Local State`,
`Extension Cookies`, Safari's `*.binarycookies`, `*.keyring`, `*.keychain-db`, KDE's `*.kwl`), and
the
`.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker` and other credential directories at any depth, all in
any letter case. The list is a superset of what `sensitiveTargetReason` calls a credential, and a
test holds the two together.

- **macOS.** The denies are case-insensitive globs (`*.[pP][eE][mM]`). ASRT emits glob denies after
  its allow block, so they win (seatbelt is last-match-wins).
- **Linux.** bubblewrap takes no globs, and ASRT's own expansion returns no paths at all when any
  directory under the folder is unreadable. So Copse walks the folder itself at spawn
  (`approvedFolderLinuxDenies`) and denies the concrete paths it finds. An unreadable directory is
  denied whole and the walk goes on. Any other walk error, more than 200,000 entries, or more than
  2,000 denies leaves the folder out of `allowRead` entirely rather than allow it without its
  denies. A walk is reused for 10 seconds, so a burst of spawns walks once, and never after: a
  credential file created inside the folder is denied to every command spawned more than 10 seconds
  later. The list is a snapshot: a credential file created while a command runs, or within those 10
  seconds, is not denied to that command.

A directory listing still shows a denied file's name, since seatbelt allows directory metadata reads
once any deny exists; its contents stay unreadable. The default groups (toolchains, caches) get no
such denies, which is why they hold only installs and package caches. Folders outside home are
readable inside the sandbox whether approved or not, and no credential list applies to them.

**No read grant answers an outside retry.** A sandbox block in a contained run never turns into an
outside-sandbox retry on the strength of a read grant, a chat's or a project's:
`promptUnsandboxedShell` no longer consults them, and a run that was contained only because its
outside paths sit under standing roots (`reliesOnStandingReadRoots`) has its retry asked
interactively, Guarded YOLO's runner-evidence path and replay leases included. The retry runs where
those denies do not exist, so it is always the user's call.
The classifier never treats a credential path as a contained read, even inside a contained root, so
`cat ../sibling/.env` asks instead of failing EPERM.

The decision log records the grant: the answered prompt writes its usual `remembered: true` line,
and a second `external-read` line sourced `project-read-grant` names the folders kept for the
project. A later read the read-outside proof accepts under an approved folder records a verdict
sourced `project-read-grant`. A read the classifier already ran contained records nothing, like any
other contained command. Removing a folder in Settings is not logged: it happens outside any thread.

## Native commits and signing

`git_commit` runs fixed add/commit argv, preserving hooks and signing. Local commands
stay inside the available project sandbox even when `git` has a remembered shell
bypass. Without containment, each commit prompts before staging. Auto-run disabled
also prompts. An unsuccessful helper never triggers an unsigned or unsandboxed retry.

On macOS, Settings → Permissions → Commit signing has an **Allow signed commits**
toggle, on by default. After a trusted sandboxed socket probe receives an OS
permission denial, Copse uses the system SSH signer, one configured public key and
the exact agent socket, without asking. The grant for that project and identity is
cached until app restart; a changed config, key, helper binary or socket re-runs the
probe and re-grants, still without asking. Setting the git_commit tool to Always ask
in Tool Permissions forces a fresh approval for every signing helper use instead, and
never remembers it. Turning the setting off blocks further brokered ssh-agent
signing. Config supplied by the repository never grants authority on its own.

The socket is available only to separately sandboxed system helpers: `/usr/bin/ssh-add -L`
checks for the configured public identity before staging, and `/usr/bin/ssh-keygen`
signs with fixed arguments selecting that key and the `git` namespace. Both executables
are pinned by their contents. The identity list is bounded and never sent to the agent.
Git and its hooks receive a single-use commit-signing endpoint; they cannot talk to
ssh-agent directly. On this ssh-agent path, the configured private key remains unreadable. The helper and key are
pinned through command-line config, so changing Git config during approval cannot
replace the approved executable. The broker accepts bounded commit objects, not
commands or arbitrary SSH authentication requests.

With the ssh-agent setting off, or when the configured identity is unavailable from
ssh-agent, a configured SSH key file has a separate one-commit consent path on macOS.
This also covers a missing agent socket or public-key file. Agent communication errors
and malformed or truncated identity lists fail closed without requesting private-key
access. If the identity list lacks an inline public key, Copse instead reports how to
load the key; there is no configured file for private-key consent.
Before staging or running hooks, the approval names the commit,
resolved private-key path, system signer and project. Copse reads no private-key
contents until approval. This approval is never remembered: only the isolated system
signer gains read access to the exact file. Git, hooks and the agent receive no key
access. File identity is checked across approval and before and after each signer
invocation. No private-key copy is written. A missing `.pub` file does not prevent signing. Passphrase-protected
keys require the existing ssh-agent path; Copse does not collect their passphrases.
When a configured public identity is available, the approved private key must match it.
Rejecting or failing never triggers an unsigned or unsandboxed retry.

Signer failures retain bounded diagnostics, including a missing key or unavailable
agent socket, instead of hiding the cause behind a generic commit error. Signature
output is never included in failure messages.

This is the commit step of a PR workflow. The Create PR dialog pushes already committed
changes; it does not commit, read signing keys or grant future signing access. PR
publication retains its own approval. Turning off the ssh-agent setting revokes socket
grants and still permits a fresh, explicit one-commit private-key approval.

The setting supports the default/system SSH signer. Custom signing programs and
other configured helpers keep ordinary project sandbox access. Linux does not get a
socket grant because its backend cannot restrict Unix sockets by path; Windows has
no project sandbox. No global socket/network allowlist is widened. The existing
pinned ASRT patch provides per-spawn macOS socket permissions for these isolated
processes. See [the threat model](threat-model.md#scoped-ssh-signing) for exact limits.

## What an approval prompt says

Task retries authorize the exact displayed command in one project, chat, human task,
execution root and containment mode. The contained option allows ten additional runs
within 15 minutes; the separately selected outside-sandbox option allows ten within two
hours. Stop revokes the chat's retries immediately, including saved answers to abandoned
approval requests. Cancellation also revokes them, except send-now interruption, which
can continue the same task. A new human task cannot reuse the
previous task's answer. Restart forgets these memory-only grants; expiry or exhaustion
requires approval again. Ordinary completion preserves retries for the same task.
Outside-sandbox scripts still use normal account access, and changing a script's contents
can change what the same command does. These are not all-command session grants.

Prompt prose explains the effect, execution boundary, and duration of the grant outside the
detail box. The box holds the complete command, arguments, or variable URL. Web-fetch,
browser-navigation, and provider-host prompts put only the requested URL there; the surrounding
copy names the origin/host and whether approval covers one request, the chat's browser session,
or a persistent Settings grant. Provider-host approval always persists, so its action is labeled
“Always allow host”. Browser origin grants cover the chat's browser session even without remembering.

Static sandbox escapes, agent-expected escapes, and retries after a sandbox failure all warn
that execution uses the user's access to files and the network beyond the project sandbox.
Commands with no available sandbox say so even when the immediate reason is that auto-run is off.
Contained prompts still warn that project files can change. The execution policy is unchanged.

GitHub write tools explain their specific remote effect. PR creation exposes the repository,
title, head, base, draft status, and body. A single literal `gh pr create` invocation with known
flags and explicit title/body gets the same publication explanation alongside the full command.
Unknown flags, shell expansions, scripts, and compound commands retain the general reasons.
These explanations are presentation only and never authorize or reroute a command.

Remembered tool approvals cover the exact tool with other arguments; schedule grants cover
future runs of the named schedule. An outside-project read grant covers the named approved files
and directories for that chat, including eligible descendants of approved directories. Other paths
ask again. The collapsed card shows “Allow reads for this chat” as its sole primary approval action.
After “Show details”, “Approve this command” is primary and “Allow reads for this chat” is secondary.
The per-command action approves only the displayed command. Batch and Activity views use the same
advice, complete details, and footer as individual prompts.

Classifier reasons are **identifiers, not copy**. The regex pass and the token pass share them
verbatim so the two dedupe against each other, and every answered prompt writes them into the
decision spine, so they must stay stable — which is why they read like rules
(`inline script (interpreter -c/-e/--eval)`) rather than like something a user can act on.

`shell-scope.ts` therefore keeps a second table, `SCOPE_REASON_TEXT`, holding one plain-English
sentence per reason, and `describeShellScopeReasons` resolves a reason list into sentences at the
moment a prompt is built. The shell prompt formatters in `permission-policy.ts` render those as a
bullet per line; the Guarded YOLO harm prompt resolves the same sentences but keeps its existing
one-paragraph `Potential harm: …` shape, because it is capped by length rather than by line. Logs,
hooks and the decision spine keep the identifiers.

Two properties this contract depends on:

- **Every rule has copy.** `ScopeReason` is derived from the keys of `SCOPE_REASON_TEXT` and
  annotates the pattern tables, the shared reason constants, and the accumulators both classifier
  passes push through, so a new classifier rule whose reason has no sentence fails to typecheck.
  The one deliberate exception is the runtime-built `absolute path outside workspace: …`, which
  bakes in an operand and so is matched by prefix instead; anything still unrecognised is shown
  verbatim rather than dropped.
- **One concern, one line.** Deduping happens on the resolved sentence, so rules that describe the
  same underlying fact collapse — a heredoc, a `-c` body and an `eval` are all "runs code written
  or built inside the command itself" (so `node --eval`, which trips two rules, reads as one line),
  and `~/` and `$HOME` are both "in your home directory". The Guarded YOLO harm prompt dedupes the
  same way but joins the result into its one paragraph rather than one bullet per line.

Prompts that offer a sandbox escape name no platform: they appear only while a project sandbox is
active, which is seatbelt on macOS and bubblewrap on Linux. `permission-policy.ts` owns the
up-front prompts and `sandbox-failure.ts` the after-a-block retry; the `expects_sandbox_block`
wording stays an expectation, per the section above.

### When missing workspace trust is the reason

Workspace trust is off for every project until the user turns it on, and while it is off the
auto-approval tiers and trusted-command routing never apply. A shell prompt says so when trust is
the only closed gate: `workspaceTrustWouldAutoApprove` (`auto-approval-config.ts`) runs the same
classifier with the trust gate removed and offers the run's project root only when auto-run is on,
the project sandbox is active, the configured level covers the command, the run is not under an
explicit host trust profile, and the policy is not Always ask. The in-sandbox prompt, the up-front
escalation and the after-a-block retry carry that root as `workspaceTrustOffer`; the package-install,
dangerous-command, Guarded YOLO and expected-block prompts never do. Trusted-command routing is not
counted, so a prompt that only a trusted-command grant would remove does not make the claim.

The desktop prompt states that Copse is asking because the project isn't trusted and shows
**Trust project…**, only when every batched request carries the same root. The button opens the same
consent as Sources (instructions, MCP servers, hooks including `sandbox: false` ones, and the shell
tiers), naming the project. `workspace:trust-offer-details` reads that name and those hooks from the
prompt's own root, not the process-global workspace, so with several windows the consent describes
the project that will be trusted. On yes the renderer sends only the prompt's id; `workspace:trust-from-approval` trusts the root
main attached to that still-open request, so no renderer-chosen path can be trusted, and an answered
or withdrawn prompt trusts nothing. Trusting does not answer the prompt: the user still runs or
rejects that command. Interactive remote clients see the prompt without the offer.

Adding a local project with Open folder or New project offers trust once, with **Not now** as the
other answer and the keyboard default, since the user did not ask for this dialog. Declining leaves the project untrusted and is not asked again when the same folder is
reopened; SSH projects and recovered or relocated projects are not offered. Copse has no clone flow,
so it never trusts a cloned repository on its own.

## Worktree preparation capability

Every project can use `preflight_worktree` and `prepare_worktree`. Preflight detects npm, pnpm,
Yarn Classic/modern, and Bun from an exact package-manager declaration or an unambiguous lockfile.
Python projects use locked uv workspace synchronization (`pyproject.toml` + `uv.lock`) or
wheel-only pip installation when every root requirement is exact and SHA-256-hashed. uv package
builds may execute repository code, which approval states; automatic pip source builds and global
Python/tool installation are disabled.
It reports runtime requirements, dependency state, declared checks, configuration problems, exact
setup commands, and a plan fingerprint. The optional `directory` selects a nested project inside
the execution root. There is no repository-name check or implicit Electron/native requirement.

Other ecosystems and optional native setup use `.copse/worktree-preparation.json` to declare argv
commands, fingerprint inputs, and read-only checks. Unknown projects receive configuration guidance.
See [the project preparation plan](plans/project-worktree-preparation.md) for the schema and examples.
Copse's own native setup uses that same declaration. Readiness covers dependencies and declared
checks; it does not claim that builds or tests pass.

Preparation displays the selected project, exact package install, every declared setup command,
and its network/write scope. A verified recurring automation run offers “Remember for this automation”
checked by default. Approving with it checked saves a schedule/project-owned grant for the exact
preparation content fingerprint, relative project directory, and offline/network mode. The same
inputs in a new worktree reuse that grant; changed inputs or network mode require approval again.
Unchecking remembers nothing, rejection creates no grant, and an explicit Always ask or Blocked
policy takes precedence. The automation editor lists saved preparation grants so they can be revoked.

Before the first unattended run, the editor's **Review worktree setup** action previews the current
plan for the selected local project and a contained relative folder. The main process computes its
commands, content fingerprint, writes and offline/network scope without executing setup. **Use this
setup** selects that exact permission; **Save automation** persists it. Cancelling the review or
closing the editor grants nothing. New selections are recomputed at save, so changed inputs or an
explicit Always ask/Blocked policy require review or a policy change before saving. Reviewing again
replaces an earlier selection for the same folder and network scope. Editing an existing schedule
does not require reviewing unchanged saved permissions again; stale grants remain visible and
removable, and cannot match changed setup at runtime. There is no receipt expiry or generic setup
allow switch. When saved preparation grants exist, **Review another setup** and its hint distinguish
the proposal fields from the saved permissions below. Changing those fields alone does not alter
the saved folder or network scope. The first unattended turn defers approvals instead of displaying a
remember checkbox;
the editor therefore provides the setup path in advance. A later human turn can also approve and
remember the exact plan through the ordinary prompt.

Ordinary threads continue to require one-time approval. Project-defined setup is labelled executable repository
code. The fingerprint from preflight is required in the tool call and is checked before approval and
again before each step; changed inputs require a new approval. Remembered automation preparation
grants cannot authorize arbitrary commands. Automatic JavaScript installs use frozen lockfiles, the package firewall, and
manager-specific lifecycle disabling. Custom steps retain their explicitly approved semantics.

Both tools require an enforcing OS sandbox and have no unsandboxed fallback. Preflight probes and
checks run with network blocked and the project/shared caches read-only. Each probe can write only
private disposable scratch, removed after execution, for manager bookkeeping. Preparation writes only the selected project and fixed
managed cache directories under `~/.copse/cache/` (`COPSE_DIR` relocates them), including Corepack,
npm, pnpm, Yarn, Bun, uv, package-firewall advisory feeds, and native build caches. Toolchains are read-only; native setup
uses a managed build home. No declaration may request broader filesystem grants. Temporary files
stay in the project; redirected cache roots and outside-worktree metadata inputs are rejected.
Root Git/editor configuration remains protected, while dependency metadata can be extracted.

Later project-sandbox shell commands receive read-only cache access and matching package-manager
cache variables without changing their install policy. Offline preparation blocks network for every
subprocess using kernel isolation with no proxy ports or sockets; other agents' network grants
cannot widen this boundary. Missing runtime versions or offline inputs fail with remediation.
Node preparation resolves PATH directory aliases and grants the canonical executable files and recognized
npm/Corepack/package-manager implementation trees. When the command is a Volta, asdf, or mise shim
in that manager's own shim directory, it also grants the manager's shim and install subtrees
(Volta `bin` and `tools`; asdf `shims`, `installs`, `plugins`, `bin`, and `lib`; mise `shims`,
`installs`, and `plugins`), read-only, since the shim runs an install it cannot otherwise reach. It
does not grant a whole fnm registry, installation parent, manager data root, or home directory.
Both the manager root and every subtree are checked after resolving aliases. A subtree that leaves
the canonical manager root, resolves to that root itself, or names a credential store earns no
recursive grant, including through its original alias. Relocate the whole manager data root rather
than linking an individual install subtree outside it. Executable aliases into credential paths
are not granted or linked into the preparation PATH.
Toolchain file targets must be regular executables. Known Codex/Claude and configured
Copse/XDG/Cargo credential stores, their aliases and ancestors are excluded. Grants name the
checked canonical paths, omitting extra exceptions already covered by the workspace or cache.
This is a point-in-time check: replacing a canonical path or its ancestors before ASRT constructs
the profile still races; it does not pin filesystem identity atomically.
Known credential-location overrides checked in both the host and child environment are
`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `GH_CONFIG_DIR`,
`DOCKER_CONFIG`, `GNUPGHOME`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE`,
`GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_CONFIG`, `NPM_CONFIG_USERCONFIG`,
`npm_config_userconfig`, `PIP_CONFIG_FILE`, each `KUBECONFIG` entry, XDG credential locations under
`XDG_CONFIG_HOME`, Cargo credential/config files under `CARGO_HOME`, and Copse stores resolved
through `COPSE_DIR`, `COPSE_PANEL_USER_DATA` and `COPSE_WORKSPACE_DIR`. This is a bounded known-store
policy, not arbitrary secret discovery; unclassified data inside an allowed cache remains readable.
Neither sandbox can start fnm's own PATH symlinks. bubblewrap bind-mounts a granted file through
its symlink, which turns fnm's `bin/npm` into a copy whose relative requires break. Seatbelt checks
read access on every symlink the kernel follows, not only on its target, so `env node` (every npm
and Corepack shebang) cannot start `bin/node` inside the denied installation although its canonical
executable is granted; `execvp` then reports `env: node: No such file or directory`. On both
platforms the contained process therefore finds these commands first through private symlinks in
its scratch directory that point at the canonical executables. Only the confined command gets them
on its PATH: contained steps can write scratch, and the unconfined wrapper shell looks up ASRT's
bare `env` launcher on its own PATH before the sandbox applies.
Runtime installation/version switching and Windows sandbox support remain separate capabilities.

## Guarded YOLO

Guarded YOLO is a session-only, thread-scoped mode armed from the composer footer. It becomes
active at the next run start and stays active until disabled or the app restarts. It does not
disable the OS sandbox.

While active:

- Routine shell commands skip ordinary scope prompts, subject to the host-owned harm gate in
  `shell-harm.ts` (`allow` / one-time `prompt` / hard `deny`). Safety confirmations in Guarded
  YOLO deny after two minutes without an answer and dismiss the prompt, returning a rewrite
  hint so unattended work can continue. Dangerous-command confirmations (including flagged
  recursive `rm`) in ordinary auto-run use the same deadline. Standard-mode prompts with
  auto-run disabled or an explicit Always ask policy keep their existing indefinite wait;
  hard denials remain immediate.
- The thread is treated as holding the outside-project read grant above. Eligible plain reads of
  non-credential paths auto-run; on macOS/Linux they stay contained with a widened `allowRead`
  seatbelt rather than a full sandbox escape. Credential targets and paths as broad as `~` or `/`
  remain hard-denied by the harm gate.
- Writing or opaque GitHub CLI forms (`gh pr create`, `gh api -X POST`, `gh api -f …`,
  `gh api graphql`, …) prompt via the harm gate. Agents should use `gh_api_read` and `git_fetch`
  ([Host-side read tools](#host-side-read-tools)) for GitHub reads and branch fetches instead. A `gh api` call is a read only as a plain GET:
  one REST endpoint (no full URL), no method other than `GET`, no field, `--input`, header or
  `--hostname` flag.
  `gh run download` may run inside the project sandbox, which contains its local writes.
  It does not receive a classifier read grant: running or retrying it outside the sandbox
  requires approval, even when the session has an active sandbox. Dedicated mutating GitHub tools
  (`GITHUB_WRITE_TOOLS`) still prompt unless the owning automation has the exact project-scoped grant
  described below. Read-only `gh` carve-outs keep the normal sandboxed path.
- Direct execution of a workspace file the gate cannot read as text prompts, except a compiled
  executable (ELF, Mach-O, PE header) inside the workspace: it has no text to inspect, and running
  it is no riskier than the `cargo run` or `make` that built it. A word starting with `#` in
  command position is a comment, not a script to inspect.
- Nothing under `node_modules` is trusted for being there. An agent can write a shim and a payload
  (`node_modules/.bin/evil`, `node_modules/evil/index.js`) or rewrite a file in an installed
  package, so a package binary is read as the program it runs and gets the answer that running
  that file with `node` gets:
  - A pnpm `.bin` shim that is exactly pnpm's template, line for line and in order, is read as the
    file it runs, wherever the shim is: as JavaScript for the `exec node` form, and as a program for
    the form pnpm writes for a native binary. `$basedir` is the directory of the path the shell
    runs, so a link to a real shim resolves from the link's directory. The shim turns each `\` in
    that path into `/`, so a shim run through a path holding one is read as the shell script it is,
    which prompts. When `$basedir/node` exists (or the host cannot say), the shim runs that program
    in node's place, as whatever it is (a copied `/bin/sh` would run the target as shell), so it
    always asks, and that program is read too. A file with any other line, or the same lines out of
    order, is read as the shell script it is, which prompts.
  - `npx <name>`, `npm exec <name>` (and every spelling npm resolves to it: `x`, `exe`) and
    `pnpm exec <name>`, directly or through `corepack` with or without a version pin
    (`corepack pnpm@10.34.5 exec`), read the workspace's `node_modules/.bin/<name>` the same way.
    `pnpm exec` runs any other command from PATH, so that command is assessed as if typed, and
    `pnpm exec -c` assesses its shell string. An option the gate does not model, which can choose another directory or
    workspace package (`--prefix`, `-C`, `--filter`, `-r`), prompts, and so does `npx ./dir`, which
    runs the package in a local directory. A scoped name (`npx @scope/pkg`) asks too: npm runs the
    binary the installed package's manifest names, which need not be `.bin/pkg`, and `pnpm exec`
    runs it as the relative path `./@scope/pkg`.
  - Registry packages are read the same way, with no exemption. Their bins are ordinarily small
    launchers that read clean; one that recursively deletes a computed path (`c8` clears its
    temporary directory) asks.
  - A `.bin` entry is a program whatever its suffix: `./node_modules/.bin/tool.png` is read, not
    skipped as an image.
  - Only the file a binary names is read, not the modules it loads: a clean entry point that
    `require`s a rewritten file is allowed, as `node entry.js` is. Package scripts
    (`pnpm run <script>`, `npm test`), `pnpm <bin>` without `exec`, and `yarn` are not followed into
    what they run.
- Script and inline code is read as code, not shell: a `${…}` template literal is not an
  expansion. Deletion calls (`rm(…)` from `fs`/`fs/promises`, `rmSync`, `unlink`, `rmtree`, …)
  deny on a catastrophic literal target and otherwise prompt, so a script that recursively
  deletes a computed path, such as `scripts/run-tests.mts` clearing its output directory, asks.
- Commands that reach past this machine's project without deleting anything ask once
  (`host-reach.ts`):
  - `ssh`, `scp`, `sftp`, `mosh`, and remote `rsync` to a host not listed under Settings →
    Permissions → Trusted SSH hosts (empty by default; every `-J`/`ProxyJump` host and any
    command-line `Hostname` override must be listed too). A trusted host still asks when the client
    would load or run local code (`-o ProxyCommand`, provider/helper options, `-F`,
    `scp`/`sftp -S`, `mosh --ssh`/`--client`, or `rsync -e`/`--rsh`), forwards a local capability
    (`-A`, `-K`, `-X`, `-Y`, or their `-o` forms), opens a forwarding or tunnel (`-L`, `-R`, `-D`,
    `-W`, `-w`, `-O forward`/`proxy`, or the equivalent `-o` options), forwards a secret-looking
    variable with `SendEnv`/`SetEnv`, weakens host authentication, selects a local control socket,
    or activates command-line hostname canonicalization. Remote commands (including
    `RemoteCommand`, `mosh --server`, and `rsync --rsync-path`) still receive the destructive-pattern
    check. Each client has its own option grammar, and clustered OpenSSH options such as `-fL…` and
    `-vJ…` receive the same checks. Trusting a host otherwise hands it commands as if it were this
    machine, including reads of its secrets. An SSH-family command under `xargs` always asks because
    stdin can append an uninspected destination or remote command.
  - printing the environment (`env`, `printenv`, `export -p`, `declare -x`, bare `set`), a
    secret-named variable (`printenv GITHUB_TOKEN`), `gh auth token`, or a keychain password, and
    any network command (`curl`, `wget`, …) whose line references a secret-named variable;
  - `launchctl`, `systemctl`, `crontab`, and `defaults` writes, `screencapture`, `osascript`, and
    every `pkill`/`killall` (a pattern cannot be scoped to the agent's own processes, so even
    `pkill -f "node scripts/watch"` can stop the user's watcher; `kill` by PID or job runs);
  - `npx`/`npm exec` (including `npm exe`, `npm -s exec` and `corepack npx`) of anything but a
    binary installed in the workspace's `node_modules/.bin`, which is read as above instead,
    package-manager initializer commands (`npm create`/named `npm init`, `pnpm create`,
    `yarn create`, `bun create`), and `pnpm dlx`, `yarn dlx`, `bunx`, `uvx`, and `pipx run`,
    which download code before running it, also through `corepack` (`corepack pnpm@10 dlx`) or
    under another name: `yarnpkg` is Yarn, and `pnpx` is `pnpm dlx`, which downloads even a name
    the workspace's `.bin` has, so it is not read as `npx`. The subcommand is found past global
    options (`pnpm --silent dlx`, `pnpm -C sub dlx`) and in npm's abbreviations (`npm cr vite` is
    `npm create vite`). Any word after an initializer subcommand names an initializer, even after
    an option (`npm init -y vite`), so `npm init -w packages/a` asks too;
  - running anything as another user (`sudo`, `doas`, `pkexec`, `su`), wherever it sits in the
    line (`… | sudo sh`);
  - running code a substitution downloads (`eval "$(curl …)"`, `bash <(curl …)`), inline or
    heredoc code that downloads and runs code or posts data (`python3 -c "exec(urlopen(…))"`,
    `perl - <<EOF` with an HTTP POST), and running or `chmod +x` on a file the same command
    downloaded;
  - a temporary directory on `PATH` (`export PATH=/tmp/x:$PATH`);
  - a secret file inside the workspace (`.env*` except templates such as `.env.example`, `*.pem`,
    `*.key`, `id_rsa`, `.npmrc`, …) read, searched, encoded or sent by a program that shows its
    contents, and CLIs whose output is a secret (`gh auth status --show-token`,
    `gcloud auth print-access-token`, `aws configure get`, `npm token`, `kubectl get secret`,
    `helm get values`, `security dump-keychain`, `git credential fill`, a `credential.helper`
    change);
  - any command other than the store's own client that names a credential store (`~/.ssh`,
    `~/.aws`, `~/.config/gh`, `~/Library/Keychains`, shell history files, …), such as
    `tar -czf - ~/.ssh` or `cp ~/.ssh/id_rsa /tmp/k`;
  - publishing (`npm`/`cargo`/`gem`/`twine` publish, `docker push`), deploying and changing
    infrastructure (`kubectl`, `helm`, `terraform`, `pulumi`, `vercel`, `netlify`, `fly`,
    `firebase`, `heroku`, `wrangler`, whose read subcommands are an allow-list), cloud writes
    (`aws`/`gcloud`/`az`/`doctl` verbs that create, delete, deploy or change IAM), Stripe calls
    other than reads, and SQL or Mongo statements that drop, delete, truncate, alter or grant;
  - containers with host access (`--privileged`, `--pid=host`, mounting `/`, `/etc`, home or the
    Docker socket), stopping or removing containers, and the payload of `docker exec` or
    `kubectl exec`, which is inspected as a command;
  - installing from a registry other than the default (`GOPROXY`, `GOSUMDB=off`,
    `--registry`, `--index-url`, …), unless every registry the command selects is listed under
    Settings → Permissions → Trusted package registries (empty by default). Trust is by origin
    and covers only settings that choose a registry; ones that switch off checksum or TLS checks
    (`--trusted-host`, `GOSUMDB=off`, `GOINSECURE`, `GOFLAGS=-insecure`), Go's `direct`, and
    `GOPROXY=off` still ask;
  - any infrastructure, remote-shell or database program (`kubectl`, `helm`, `terraform`, cloud
    CLIs, `ssh`, `psql`, …) that names a cluster context, namespace, cloud project or profile, or
    host listed under Settings → Permissions → Production targets (empty by default), reads
    included. Matching is on whole words the command passes (`--context=prod-eu`,
    `deploy@db.prod.example`, a URL's host), never substrings. The list can only add prompts;
  - sending a request body or upload to a host other than loopback (`curl -d`, `-T`, `-X POST`,
    `wget --post-file`), opening a listener or relay (`nc -l`, `nc -e`, `socat`), and mail;
  - test and load runners pointed at a non-loopback URL (`pytest --base-url https://…`,
    `artillery run --target …`), `act -W` with a workflow URL, bulk database loaders (`pgloader`,
    `pg_restore` into a database, `mongorestore`, `mongoimport`, `mysqlimport`, `redis-cli --pipe`),
    `influx` verbs that write or delete (`write`, `delete`, `restore`, …) and SQL run
    from a file or stdin (`psql -f`, `mysql db < dump.sql`, `cat dump.sql | psql db`);
  - filtering shell history for a secret-named word (`history | grep -i token`);
  - release work (`release-actions.ts`): loading a secret file into the shell (`. ./.env.release`,
    `source .env`, including inside `bash -c` or after `if`), release signers (`sign_update`,
    `generate_keys`, `minisign`, `signify`, `codesign --sign`/`-fs`, `gpg --sign`/`-ab`,
    `xcrun notarytool submit`; `--help` alone and ad-hoc `codesign --sign -` run), a task-runner or
    package-script target that starts with `ship`, `release`, `publish`, `deploy`, `notarize` or
    `upload` (`make ship-release`, `npm run release:mac`; `make -n`/`--dry-run` runs), pushing a tag
    (`refs/tags/…`, `tags/…`, `tag <name>`, a version-shaped ref such as `v1` or `v1.7.0`, `--tags`,
    `--follow-tags` and the prefixes git accepts for them), a push that rewrites or deletes remote
    refs (`--mirror`, `--prune`, `--delete`, a `+` refspec), moving a tag (`git tag --force`), a
    `git -c` or `--config-env` override of `credential.*`, `core.sshCommand`, `core.askPass`,
    `core.fsmonitor`, `core.hooksPath` or an `include` (also as a lasting `git config` write), a
    `GIT_ASKPASS`/`SSH_ASKPASS`/`GIT_SSH`/`GIT_SSH_COMMAND` or `GIT_CONFIG_*` assignment, a secret
    file fed through `<` or copied (`cp .env /tmp/e`, `cp -t /tmp .env`; making `.env` from
    `.env.example` runs), `ssh-add` other than `-l`/`-L`, and `env` behind another wrapper
    (`nohup env`). Replays of real history and a red-team set found each of these allowed
    unsandboxed. The command line is all the gate sees: a tag push that `push.followTags` or a
    `remote.<name>.push` refspec in git config adds is not caught, and the remote-write
    auto-approval tier refuses each git spelling above;
  - more release and secret work (`release-work.ts`), from a generated adversarial set: a registry
    login handed a credential (`docker`/`podman`/`helm registry login --password-stdin` or `-p`),
    `kubectl config view --raw`/`--flatten` (also after global flags and as `--raw=true`), a
    private-key export (`gpg --export-secret-keys` and the prefixes gpg accepts, such as
    `--export-secret-key`), a release tool (`goreleaser` with no subcommand or `release`,
    `changeset publish` also through `pnpm`/`npx`, `semantic-release`, `release-it`; `--snapshot`
    and `--dry-run` run), a git alias given with `-c` (expanded, following an alias that names
    another, and asked about when `--config-env` supplies the body), and `GIT_TRACE_REDACT` set to
    any value git reads as false (as an assignment or `export`, not in `echo`). Code handed to an
    interpreter asks when it dumps the whole environment (`ENV.each`, `dict(os.environ)`,
    `JSON.stringify(process.env)`), reads a file named like a secret (`.npmrc`, `.env`, a key), or
    runs a literal program from an argv array (`subprocess.run(["gpg", "--detach-sign", f])`,
    `execFileSync("gh", ["release", …])`), with adjacent string literals joined first
    (`"rel" + "ease"`). These are regular expressions over source, a floor rather than a parser:
    many other spellings of the same code are not caught. A program the code computes
    (`sys.executable`) is not read;
  - what a wrapper or task runner runs, looked through in this gate only (standard mode's argv
    unwrapping is unchanged): `caffeinate`, `mise exec … --`, `asdf exec`, `corepack <manager>`,
    `uv`/`poetry`/`pipenv`/`pdm`/`rye`/`hatch run` and `bundle exec`; and the recipe a `just`
    recipe, a `task` Taskfile task or an npm/pnpm/yarn/bun script runs (including `pre`/`post`
    scripts and the `pnpm <script>` shorthand), read from the nearest project file at or above the
    directory a `cd` moved to, with its dependencies first. `set dotenv-load` (or a just
    `--dotenv-path`) and a Taskfile `dotenv:` naming a secret file ask. A payload read this way
    passes on refusals and every specific reason, but not "could not be inspected" uncertainty, git
    clean-up inside the repository (`git clean`, `git reset --hard`), or a recursive delete of
    literal paths inside the workspace (`rm -rf dist`): the gate never asked about those for the
    invocation before. A delete outside the workspace, or of a variable or glob, still asks. The
    reader does not follow `just --justfile`, `task --taskfile`, workspace filters (`pnpm -r`,
    `--filter`) or Taskfile includes;
  - `find` deletions rooted outside the workspace (`find /x -exec rm {} +`,
    `find /x | xargs rm`), and `git filter-repo`.
- Credential reads stay hard-denied when a redirect such as `2>&1` follows them and when the gate
  has no workspace root. A shell's first operand (`bash ./payload`) is inspected whatever its
  name. A program run by absolute path is an installed program when it lives under a system root
  (`/usr`, `/bin`, `/opt`, `/System`, …) or a home toolchain directory (`~/.cargo/bin`,
  `~/.local/bin`, nvm, Volta, mise, asdf, pyenv, Xcode's DerivedData, …). Anywhere else a script's
  text is assessed and an unreadable or missing program prompts. Only a word the shell parse puts in
  command position counts: a path the fallback lexer cuts out of quoted text (`sed "s|/etc/x|y|"`)
  or one glued to a substitution (`$(…)/Platforms`) is not executed. A program in command position
  is inspected however its path is spelled (`$HOME/x.sh`, `"$HOME/x.sh"`, `'/abs/x.sh'`); a spelling
  the gate cannot match to the parse is inspected rather than skipped. Anything run from a temporary
  directory (`/tmp`, `/var/folders`, …) is inspected or prompts, and so is the program an
  `rg --pre` or `tar --to-command` flag names.
- Other network / outside-workspace commands may still auto-run unsandboxed when the harm gate
  allows them. When a classifier connection is chosen under Settings → Classifiers → Safety
  screening, such a command first gets its second opinion (`tier-screening.ts`). A P(`ask`) of at
  least 0.5 turns the allow into the harm gate's one-time confirmation. The classifier can only add
  a prompt: a missing, slow or failing connection leaves the harm gate's allow standing. A command
  that stays inside the project sandbox is not asked. Every confirmation ends "Approve this command
  once?", because an ask-once prompt need not be destructive.
- **Contain first (opt-in, off by default).** Settings → Permissions → Guarded YOLO → "Keep commands
  in the project sandbox until you approve leaving" (`guardedYoloContainFirst`) trades prompts for
  containment. With it on and the project sandbox running, a network or outside-workspace command
  that is not on the trusted-command list starts inside the project sandbox whatever the harm gate
  decided (`guardedYoloContainsShellCommand` in `command-routing-config.ts`). The gate, `run_shell`,
  `run_background` and todo checks make that call on the same raw command, so the audit says
  "project sandbox" for the same runs that get one, and the second opinion above is skipped for
  them because there is no escape to screen. Leaving the sandbox then always reaches a person, and
  only after a block the sandbox reported:
  - `run_shell` offers its reactive retry on runner evidence (a recorded violation or wrapper
    failure) or a known denial signature. Guarded YOLO's runner-evidence auto-approval is off, and
    the retry prompt is interactive (`requireInteractiveApproval`): the auto-approval level, a
    turn-tree replay lease and a standing read grant cannot answer it. A command contain-first
    moved inside is offered that retry even when the static verdict alone would not offer it (a
    network-only command would otherwise have run outside, so a contained network block is real).
  - In `run_shell`, the agent's `expects_sandbox_block` hint is ignored: it neither moves a command
    outside unasked nor asks up front. A denial this thread already approved (`denial-cache`) still
    asks up front, interactively. `run_background`'s hint keeps its existing interactive up-front
    prompt.
  - `run_background` starts the command contained; `retry_of` after a reported block asks, as it
    always does. A todo check has no retry, so a blocked check fails.
  - A command whose harm-gate confirmation the user approves also starts contained, and asks again
    if the sandbox blocks it.

  With the setting on and **no** project sandbox (Windows, or a sandbox that failed to start), the
  gate fails safe instead of acting as if the setting were off: a Guarded YOLO allow of a command
  whose scope verdict is `external` or `ambiguous` becomes the harm gate's one-time confirmation,
  as standard mode asks for such commands without a sandbox. A remote (SSH) workspace, where the
  local sandbox never applies, is unchanged.

  Trusted commands keep their unsandboxed routing, and ACP agents, which run commands in their own
  process, are unchanged; the setting's description says both. The trade-off is stated there too: a
  command the harm gate wrongly allowed cannot reach the rest of the machine or the network unasked,
  but work that genuinely needs the network or other folders asks each time it runs.

- A shell builtin that assigns variables for later commands (currently `printf -v`) requires the
  one-time harm confirmation; changing `PATH` can otherwise replace the command being authorized.

Host shutdown/reboot hard denials require a parsed command invocation, including wrappers and
nested shell payloads. Filenames, ordinary arguments, quoted text, and shell comments are not
invocations. A shutdown-related text match in arbitrary interpreter source is uncertain and uses
the existing one-time harm confirmation; literal child-process shell payloads are still inspected
and can be hard-denied. The confirmation shows the exact command, the uncertainty, and whether it
will run inside or outside the project sandbox. Approval applies only to that invocation and cannot
be remembered; declining prevents execution. It does not override a confirmed hard denial.

A `PATH=` or `export PATH=` value is not an outside path either. It names directories to search
and opens none of them, and a program found through it still runs inside the sandbox, so
`export PATH="$HOME/.cargo/bin:$PATH"; …` no longer forces a contained command outside.
Auto-approval, which runs commands outside the sandbox, still refuses the assignment.

Text that names no file is not a path. The pattern of a `grep`/`rg` search and the operands of an
`echo`/`printf` whose output is not piped onward are masked before the outside-path rules run, so
`grep -v "//"` is not a read of the filesystem root and `echo "/tmp/x"` does not leave the
workspace. Recognition is an allow-list (`inert-operands.ts`): one unknown search flag, any
substitution, or a head that turns text into commands or paths (`xargs`, a shell, an interpreter)
disables it, and a masked path that appears in any other word stays visible. A `sed` script is
masked only when the whole `sed` is a read-only filter (no `-i`, script file, or `r`/`w`/`e`
command), so `sed -n '/^\/api\//p' a.ts` reads `a.ts`; an escaped path is kept when any other word
holds it with or without its escapes. `awk` scripts are not masked: they can read and write files.
A `../` in a pattern (`rg "from '../lib'" src`) is text only when no other word holds `..` and the
command has no `$` expansion, so `rg '../x' ../other` still leaves the workspace. A program name in
a pattern (`rg 'close|open' src`) is not that program running: it is ambiguous and runs contained.

`~/…` and `$HOME/…` (either spelling) that resolve inside the workspace are the workspace. `$HOME`
is trusted only when nothing else in the command mentions `HOME`, so `HOME=/ …` and `unset HOME`
keep it an expansion that prompts.

A pipe into an interpreter prompts, except into a `python`/`node` program given inline as the first
argument (`python3 -c …`, `node -e …`) whose source has no execution, dynamic-import, or file-write
primitive: that program reads the pipe as data.

Interpreter inspection recognizes Node's `.mts` and `.cts` launchers as well as `.mjs`, so a later
configuration-file argument cannot accidentally be inspected in place of the launcher.

Update this document and the Guarded YOLO / harm / read-outside tests with any intentional change.

## Environment setup

Environment setup ([plan](plans/environment-setup.md)) reviews the prompts a person answered in the
project open in the asking window and suggests values for settings this contract already defines: the shell
auto-approval level, trusted commands, web origins, trusted SSH hosts and trusted package
registries. It changes no rule. An applied suggestion has exactly the effect of the same value
typed into Settings → Permissions.

- **Evidence is the user's own answers.** Main reads the decision log's `user` and
  `mobile-device` verdicts from the last 30 days and joins each shell decision to its `run_shell`
  or `run_background` call (durable shell decisions omit the command). Classifier, hook and system
  verdicts, timeouts and repository content are never evidence.
- **Every suggestion is a counterfactual.** The deterministic rule that raised each prompt runs
  again with the candidate value added (`assessAutoApproval`, `resolveCommandRouting`,
  `assessShellHarm`); a candidate is kept only when it would have removed the prompt. A command
  auto-approval recognises as a shape never counts toward trusting its binary, so `git push` can
  suggest a tier but never trusting `git`. A candidate needs 3 approvals from at least 2 threads,
  and any refused prompt it would also have removed marks it declined.
- **Main owns the values.** A review is issued under an opaque id; the renderer sends back only the
  ticked suggestion ids. Trusted commands, SSH hosts and package registries never start ticked.
- **Scope.** Offered only in a trusted workspace with auto-run on, at most every 14 days, and never
  to an agent: there is no tool for it, so read-only runs, automations, unattended containers, ACP
  agents and paired clients cannot open or apply it. The auto-approval suggestion is left out where
  the sandbox is inactive.
- **Record and undo.** Each applied or undone value is appended to
  `user-data/environment-setup.jsonl`. Undo, offered until the app restarts, removes exactly the
  values one apply added and restores a raised level only if nobody has changed it since.

## Automation-scoped tool grants

Automation schedules default to no extra approvals. A user may opt one schedule into exact MCP
tool names and a fixed catalogue of mutating Copse GitHub actions. These grants are stored with the
schedule, never as ambient thread or application trust, and the gate resolves them only from the
latest thread that main recorded as created by that schedule. Renderer-visible thread metadata is
only a claim: the gate corroborates its schedule, thread id, and trigger time against the
main-owned schedule run record before using a grant. Read-only mode and tool-gate hooks still run
first. A global **Blocked** policy rejects before the schedule grant, and **Always ask** forces a
fresh prompt without offering to remember the answer back to the schedule.

Copse GitHub grants cover the current project repository only. Passing an explicit `owner` or
`repo` keeps the normal per-call prompt. Shell commands, file changes, web/browser origins,
sensitive-data reveals, ACP agent permission kinds, and model-spend approvals are deliberately not
eligible. An eligible prompt raised inside an automation offers to add that exact action or MCP
tool to the owning schedule. That “Remember for this automation” box starts unchecked, so approving
alone grants nothing beyond the current call; only an exact preparation plan's offer starts checked
(see [Worktree preparation capability](#worktree-preparation-capability)). Ordinary threads retain
their existing global MCP “always allow” behavior.

The first turn of a verified schedule-created thread runs in deferral mode. A
prompt without a schedule grant records a pending request and returns a
non-execution error to the agent instead of waiting at a modal. The result
includes a request id; `deferred_approval_status` reads only requests owned by
the current thread. Later user turns use ordinary interactive approval.
Resolving a queued request records the human decision; it does not prove that
the original action ran.

PR maintenance also offers separate grants for `git_push`, `gh_pr_merge`, `gh_pr_comment`,
and `gh_pr_resolve_review_thread`. Push publishes one branch to origin and only replaces
rewritten history with an explicit full remote SHA lease, and refuses unsigned commits when
the checkout sets `commit.gpgsign`. Merge uses the repository's merge strategy and requires an
expected head SHA; it refuses drafts, outstanding change requests, and PRs without an approving
review of that head commit, and never requests administrator bypass.
Review-thread resolution checks the thread's repository and PR before mutation. The three
PR maintenance actions require the host GitHub CLI. These grants do not authorize shell
scripts, general network access, or tool calls from unrelated threads.

## Remote artifact image downloads

Automatic hydration of remote-agent artifact images never fetches image bytes in the Electron
main process ([design and validation record](plans/sandboxed-artifact-image-downloads.md)).

- **Authorization first.** The renderer names the project and thread it shows. Main requires the
  thread's durable `remoteAgentLink`; an agent ID from the transcript only selects that link and
  never creates one. Path, provenance and sandbox-platform checks run before any network request.
- **One credentialed request.** Main asks the configured Cursor API for a signed URL with a 10 s
  timeout and a 64 KiB bound, and does not follow redirects. The URL must be HTTPS on port 443,
  without userinfo, a fragment or an IP literal, on an exact approved download origin. A returned
  URL never approves its own host.
- **Per-job host and confinement.** Each download gets a short-lived host
  (`dist/main/artifact-image-host.js`) with its own ASRT manager and egress proxy, so the
  allowlist never touches main's process-global scope or another job. The downloader runs inside
  ASRT with no writes, home and temp reads denied, no Unix sockets or local binding, and an
  environment built from scratch. Its only route is the job proxy: authenticated `CONNECT` to an
  approved host on 443, resolved once, refused if any answer is non-public, and dialled by vetted
  address.
- **Bounded, verified output.** At most three redirects, each rechecked. Identity encoding only.
  PNG, JPEG, GIF or WebP with a matching signature, at most 16,384 px per side and 40 Mpx. 15 MiB
  enforced while streaming, a 30 s deadline and a 10 s idle stall. Main and the host each verify
  the frames, digest and type on their own; partial output is never shown or cached.
- **Fail closed.** Windows, a failed ASRT start or a policy denial leaves the image unavailable
  with its alt text. There is no unsandboxed retry; only transient failures offer Retry, and a
  retry re-authorizes and fetches a fresh signed URL.

An explicit click on a Cursor artifact link uses a separate, user-initiated Save flow. Main checks
the chat's durable current link and its bounded, main-recorded recent Cursor agent IDs before
asking the provider for a signed URL. It accepts only the exact configured HTTPS download origin,
rechecks up to three redirects, and reads at most 32 MiB within 30 seconds. Any file type can be
saved through the main-owned file dialog; the bearer URL stays out of the renderer and browser
history. Unlike automatic image hydration, this explicit download fetch runs in main after the
click and does not claim the per-job ASRT containment described above. Cached OpenAI artifacts
use the same Save dialog after checking the owning project and chat.

## Implementation map

Sandboxed native commands and ACP processes redirect `TMPDIR`, `TMP`, `TEMP`, zsh's
`TMPPREFIX` and `CLAUDE_CODE_TMPDIR` into the active thread's scratch under
`workspace/tmp/threads/<thread-id-hash>`. Sandboxed PTYs use that assignment through the active
thread execution context; host operations without a thread use the separate `workspace/tmp/host`
leaf. Explicitly unsandboxed user Shells tabs preserve their original temp environment, including
`TMPDIR`, `TMP`, `TEMP`, `TMPPREFIX` and `CLAUDE_CODE_TMPDIR`; they do not share the agent-writable
scratch directory. The sandbox write grant,
child environment and classifier resolve the same directory. Absolute scratch paths, including
macOS `/var` and `/private/var` spellings, are recognized; sibling prefixes, another thread's
directory and escaping symlinks retain outside-path classification. Setting `TMPDIR` in command
text never grants a root. Grants are anchored to the trusted canonical store parent and fixed
scratch components; validation refuses scratch symlinks and grant roots never follow a controlled
leaf. The private ACP session-host request
carries the main-owned thread identity so hosted agents resolve the same assignment; agent
environment text supplies no scratch authority. For isolated loopback tasks, main selects the
temp directory before crossing the process boundary; the host checks that choice against the
carried filesystem overlay and uses the same read-only fallback. zsh uses
`TMPPREFIX` for large heredocs independently of `TMPDIR`; leaving its default `/tmp/zsh` breaks
patch commands even when every destination file is inside the workspace. This redirect does not
widen the sandbox's writable roots or change the approval policy. When `COPSE_DIR` is reached
through a symlink, Copse canonicalizes the scratch directory before setting `$TMPDIR`; macOS
seatbelt otherwise rejects traversal through the home-directory link before its target allow can
apply.

ASRT bakes its own `TMPDIR` into every wrapped command, after the spawn env, from the wrapping
process's `CLAUDE_CODE_TMPDIR` (else `/tmp/claude`). `withSandboxWrapTmpDir` (`tmp-env.ts`) sets
that variable in Copse's `process.env` only while a wrap is in flight and restores the user's own
value when it settles; concurrent wraps for one directory share it, and a wrap for another waits.
It is never left set: an unsandboxed Claude Code that inherited it would keep its `claude-<uid>`
files in the scratch directory every contained command can write. `envForRendererChildProcess`
and the ACP worker spawns drop it if a child starts mid-wrap. Each flavour gets one temp directory
it can write (`sandboxTmpDirFor`): the workspace scratch directory when the overlay grants it,
ASRT's `/tmp/claude` for a read-only overlay, and the cell's own `tmp` for a review cell.

The wrapper shell that starts each sandboxed process (native commands, PTYs, background tasks,
review cells, worktree preparation and ACP agents) gets a `PATH` with only its absolute entries, in
order (`withSandboxShellPath` in `sandbox-argv.ts`), plus `/usr/bin` and `/bin` when missing. Empty
and relative entries (`::`, `.`, `bin`) are dropped, so no lookup the wrapper makes depends on its
working directory; the confined process inherits the same `PATH`. The worker processes that run
ASRT themselves (the port-binding, ACP session-host and ACP probe workers) start in the workspace
and get the same `PATH`. On Linux every ASRT config, and worktree preparation's direct bubblewrap
wrap, also names `bwrap` and `socat` by absolute path (`sandbox-binaries.ts`): the first executable
copy in `/usr/bin`, `/bin`, then the absolute entries of Copse's own `PATH`. When none exists the
sandbox does not start, as when bubblewrap is not installed. The configs also name ASRT's
`apply-seccomp` helper and its JVM proxy-agent jar explicitly; in a package both resolve to
`app.asar.unpacked`, because bubblewrap cannot exec or bind a path inside `app.asar`. macOS ASRT has no option for the path
of the `env` it starts with, so there that lookup searches the absolute `PATH` entries in order.

On macOS the project seatbelt also allows writes to direct children of the per-user Darwin temp
directory returned by `getconf DARWIN_USER_TEMP_DIR` (typically `/var/folders/…/T`). Apple
converters such as `sips` ignore `$TMPDIR` and stage files there. The shallow `T/*` grant keeps
SVG→PNG (and similar) contained without making nested workspaces, all of `/var/folders`, or `/tmp`
writable. Linux and Windows are unchanged.

The project sandbox denies reads of the home directory and re-allows only what contained commands
need to run: the workspace, the user's git config and the files it includes, the chat store, Copse's
own caches, the Node toolchain found on `PATH` (never home or above it, and from `~/Library`,
`~/.local` or `~/.config` only `lib/node_modules`), and the rustup toolchain (`$CARGO_HOME/bin`,
`$RUSTUP_HOME/toolchains`, and `$RUSTUP_HOME/settings.toml`). The rest of `$CARGO_HOME` stays denied: `credentials.toml` and
`config.toml` can hold registry tokens, and the registry and git caches are downloaded sources, not
a toolchain. So `cargo --version`, `rustc`, and `rustfmt` run contained, while a build that needs
the registry still fails contained and offers to run outside.

The git config grant is `~/.gitconfig`, the global ignore files, and the whole `~/.config/git`
directory, because an `include.path` or `core.hooksPath` often points into it and git treats EPERM
on an included file as fatal. Git's XDG credential store, `~/.config/git/credentials`, holds
plaintext tokens, so it is denied again inside that grant: on macOS ASRT emits the nested deny after
the allows, and on Linux it masks the file with `/dev/null` (a missing file cannot be created
contained, because the directory is bound read-only).

### Host-run configuration written by contained commands

A contained command can write anything in its workspace, and some workspace files configure
programs that run later outside the sandbox. ASRT's mandatory write denies cover only some of them
(`.mcp.json`, `.claude/commands`, `.claude/agents`, `.git/hooks`, …), Copse keeps
`allowGitConfig: true` so ordinary git work runs contained, and on Linux bubblewrap can deny only a
path that already exists. So every agent command that runs contained (`run_shell`,
`run_background`, hook commands) is wrapped in a snapshot-and-compare check
([`workspace-integrity.ts`](../src/main/project-sandbox/workspace-integrity.ts)):

- **What is guarded.** Only paths the command's own write policy lets it write: a change anywhere
  else cannot be the command's, so the check never touches it. In a linked thread worktree that
  leaves out the primary checkout's `.git/config`, `.git/hooks` and its siblings' admin
  directories, which the contained profile denies; a `.git/hooks` the mandatory denies cover is
  skipped too, except on Linux while it does not exist yet (bubblewrap can deny only existing
  paths). Within that: agent and hook configuration in the workspace: `.claude/settings.json`,
  `.claude/settings.local.json`, `.claude/hooks/`, `.codex/`, `.cursor/{mcp,hooks,cli,environment}.json`,
  `.cursor/hooks/`, `.gemini/settings.json`, `.qwen/settings.json`, `.copse/hooks.json` and
  `.copse/worktree-preparation.json`; and the shell hooks that run on `cd` in the user's own
  terminal, outside any sandbox: direnv's `.envrc` and mise's `mise.toml`, `.mise.toml`,
  `mise.local.toml`, `.mise.local.toml`, `.config/mise.toml`, `.config/mise/config.toml`,
  `.config/mise/config.local.toml`, `mise/config.toml`, `.mise/config.toml` and the `conf.d/`
  directories beside them (a previously trusted file can be rewritten), plus the files an existing
  `.envrc` loads with `dotenv`, `dotenv_if_exists`, `source_env` or `source_env_if_exists`
  (default `.env`), because direnv approves only `.envrc` itself. Git administration the command
  can write: `config` and `config.worktree` of the checkout's git directory, each
  `worktrees/*/config.worktree`, submodule `config` files and `hooks/` under `modules/`, a linked
  worktree's `.git` pointer file, any file the config includes from inside the workspace, and the
  directory `core.hooksPath` names when it is inside the workspace. So is the git administration of every
  submodule the index lists that is checked out with its own `.git` (an embedded `.git` directory,
  or the directory a `.git` file names), because a plain `git status` in the parent runs a status in
  each one with that submodule's own config. `worktrees/` and `modules/` symlink entries are
  guarded themselves. An existing submodule `.git` pointer or symlink is guarded along with its
  canonical administration target; a new pointer or symlink is reverted. Includes are followed recursively,
  including conditional includes and canonical targets behind existing links. A read-only outside
  include is inspected too when it can lead back to writable workspace config; only paths the
  command's write policy allows are guarded or restored. Before admission, an unreadable include,
  a cycle, more than ten include levels, more than 128 config files or more than 16 MiB of config
  bytes refuses the contained command rather than silently leaving part of the graph unguarded.
  Included `core.worktree` or `core.bare` overrides, and relative hook paths whose checkout cannot
  be resolved from administration metadata, also refuse admission. Every directory between the
  workspace and a guarded path is
  recorded too, so a planted symlink counts as a change. Every name in a guarded directory is
  listed; past 20,000 entries the directory counts as changed and is rebuilt from the baseline.
- **When it is checked.** The snapshot is taken before the command starts and compared when it
  closes. Overlapping contained commands in one workspace share a baseline, and an unsandboxed agent
  command first checks every workspace that still has a contained command running, so a background
  task cannot leave a change for an agent command Copse launches outside the sandbox to pick up.
  Nothing watches the files while a contained command runs: the user's own tools (an IDE's git
  integration running `git status`, direnv or mise on `cd` in a terminal) run whatever a running
  task has planted until the task ends or Copse launches something unsandboxed.
- **What is reverted.** Any change to agent or hook configuration is reverted: an edit is restored, a
  new file or directory is removed, a redirected parent is replaced. A guarded directory that
  appears empty, or holding only `*.sample` hooks as `git init` leaves them, is no change. Git
  config is compared through git's own parser (`git config --file - --no-includes --null --list`),
  and a change is reverted only when an entry that can start a program was added, changed or
  removed. That is an allowlist
  ([`git-config-policy.ts`](../src/main/project-sandbox/git-config-policy.ts)): upstream tracking,
  remote refspecs, the URLs of a remote the command adds (`git remote add`), `submodule.*` (built-in
  update modes only), `user.name`/`user.email`, the exact `git lfs install` filter and inert sections
  such as `branch`, `color` and `gc` stay; everything else, including `core.fsmonitor`,
  `core.hooksPath`, `core.sshCommand`, `core.pager`, `core.worktree`, `alias.*`, filter/diff/merge
  drivers, credential helpers, `include*` and keys git adds in future, is reverted. So is any change
  to where an existing remote points: `remote.<name>.url` and `pushurl` of a remote that was already
  configured (set, removed or renamed), `remote.pushDefault`, and `url.*.insteadOf` /
  `pushInsteadOf`, because scoped network access derives the allowed host from the remote URL and a
  later approved `git push origin` would otherwise send the workspace to the new host. Only the
  changed keys are put back, edited by git in a private temp file, so everything else in the file
  stays; the whole file is restored only when that edit cannot be made or git cannot parse one
  side. A `.git` directory replaced by a gitdir pointer is removed, not recreated empty, because git
  would then search parent directories.
- **How it is reverted.** The revert runs in the sandbox fs worker under the workspace's own write
  policy ([`workspace-integrity-restore.ts`](../src/main/project-sandbox/workspace-integrity-restore.ts)),
  so whatever a still-running contained process does to the paths in between, the revert cannot
  reach further than that process could. Each step also re-checks with `lstat` that every directory
  above its path is a real directory, skips anything below a step that failed, and writes through an
  exclusively created temp file with an unpredictable name.
- **When a revert fails.** The change stays a difference from the baseline instead of becoming it:
  every later check tries again, the guard outlives the command, and an unsandboxed agent command
  whose working directory overlaps that workspace is refused with an error naming the paths until
  the change is undone (or Copse restarts). Copse's own host-side git (its git tools, worktree
  setup) is not blocked.
- **How it is reported.** The command's result gets a note naming each path and git key and telling
  the model to ask the user. A `decision` line with `kind: "workspace-integrity"`, `actor: "system"`
  records paths and keys, never config values.

Limits: the check cannot tell who made a change, so an edit the user makes outside Copse to a guarded
file the command could also write, while a contained command runs in that workspace (a long
foreground command or a background task), is reverted when it ends or an unsandboxed command
starts; for git config only the program-starting keys are put back. Copse's own host-side writes
during a contained run count the same way, but the keys it writes (`extensions.worktreeConfig`,
`branch.*`) are inert. A nested `.envrc` or mise file in a subdirectory is not guarded. Files that
run only when the user runs the project itself (`package.json` scripts, `conftest.py`,
`.cargo/config.toml`, `.bundle/config`) are workspace code, not configuration, and are not guarded:
they run when the project's own build or tests run, which stay contained. Instruction-only
directories (rules, skills) start no program and are often written on request, so they are not
guarded either.

For each `node` on `PATH` the sandbox re-allows the binary and the directory holding it. It
re-allows the directory above `bin` only when that looks like a version install (nvm's
`versions/node/vX.Y.Z`, a Homebrew Cellar keg): it must hold `lib/node_modules`, must not be home or
one of its ancestors, and must sit at least two levels below home, judged on both the spelled and
the canonical path (a `PATH` entry can reach home through an alias). A shallow home root that passes
the rest (`~/.local` as an npm prefix, `~/.n`, an unpacked tarball) gets only its
`lib/node_modules`. So `~/bin/node` or `~/.local/bin/node` never turns `~` or `~/.local` (and
`.ssh`, `.aws`, `.npmrc` with it) into a read grant. A symlinked `node` also grants its target's
install, but only when the target is a `node` in such a version install: a `PATH` directory a
contained command can write, such as a checkout's `node_modules/.bin`, could otherwise hold
`node -> ~/.ssh/id_ed25519`. A version manager that keeps its shims in a top-level home directory
gets the shim directory plus the trees the shim runs from, read-only, not the whole manager
directory: Volta (`$VOLTA_HOME/bin`, default `~/.volta/bin`) adds `$VOLTA_HOME/tools`, and asdf
(`$ASDF_DATA_DIR/shims`, default `~/.asdf/shims`) adds `installs`, `plugins`, `bin` and `lib` under
`$ASDF_DATA_DIR`, plus `~/.tool-versions` and `~/.asdfrc`. A manager root that is home or an ancestor
of it adds nothing. Shims that resolve through their manager's whole directory (nodenv, `mise` in
shim mode) get only the shim directory, so their `node` fails contained and offers to run outside.

It also re-allows, read-only and only when the directory exists, the installed package-manager and
interpreter caches: Corepack's cache (`$COREPACK_HOME`, else `${XDG_CACHE_HOME:-~/.cache}/node/corepack`,
plus `~/Library/Caches/node/corepack` on macOS), fnm's `node-versions` and `aliases` (under `$FNM_DIR`, else
`${XDG_DATA_HOME:-~/.local/share}/fnm`, plus `~/Library/Application Support/fnm` on macOS), `~/.bun/bin`, `~/.pyenv/versions`, and
`~/.local/share/uv/python`. A Corepack-pinned pnpm or yarn, `bun test`, and a uv or pyenv `.venv`
whose `bin/python` links into those installs therefore start contained instead of failing and
offering to run outside. None of these roots is writable (a writable shim on `PATH` would run later
outside the sandbox), and a root is dropped when it is or contains home, or contains or sits inside
a credential path (`~/.npmrc`, `~/.yarnrc.yml`, `~/.config/pnpm/rc`, `~/.bunfig.toml`,
`~/.config/uv`, `~/.pypirc`, `~/.config/pip`, `~/.netrc`), a shared sensitive-path policy credential
store such as `~/.ssh` or `~/.config/gh`, or Codex/Claude profile data. Copse's user-data, LAN and
conversation stores are protected at their configured locations; its managed Corepack cache stays
eligible. Credential-store aliases are resolved too, so linking a credential directory into a cache
does not make its canonical contents eligible. These checks also apply to cache-root aliases.
Read grants use the checked canonical destination, so replacing the original alias cannot redirect
a later ASRT normalization. Replacing the canonical path or an ancestor before profile construction
still races; this check does not pin filesystem identity atomically.
Known credential-location overrides checked in both the host and child environment are
`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `GH_CONFIG_DIR`,
`DOCKER_CONFIG`, `GNUPGHOME`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE`,
`GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_CONFIG`, `NPM_CONFIG_USERCONFIG`,
`npm_config_userconfig`, `PIP_CONFIG_FILE`, each `KUBECONFIG` entry, XDG credential locations under
`XDG_CONFIG_HOME`, Cargo credential/config files under `CARGO_HOME`, and Copse stores resolved
through `COPSE_DIR`, `COPSE_PANEL_USER_DATA` and `COPSE_WORKSPACE_DIR`. This is a bounded known-store
policy, not arbitrary secret discovery; unclassified data inside an allowed cache remains readable.

Everything inside an allowed root is readable, so a pyenv or conda prefix's own `pip.conf`, `pip.ini`, or `.condarc`
can carry an index or channel token, and a contained command can read it. That is accepted, because
the sandbox cannot deny a file pattern inside a read-only tree on both platforms (bubblewrap binds
concrete paths). Keep such tokens in the user-level files above, which stay denied. Shells in a
worktree with a valid preparation plan point `COREPACK_HOME` at Copse's Corepack cache only after
preparation has stamped the worktree; before that, Copse's cache is empty, so they keep the user's.

- `permission-policy.ts`: pure permission decisions, MCP decisions, outside-sandbox classification,
  and prompt-body formatting.
- `@copse/shell-guard` (`packages/shell-guard/`): the deterministic classifiers, host-free.
  `shell-argv.ts` (lexing, wrapper unwrapping, read-only tables), `shell-scope.ts` (static
  `sandbox` / `ambiguous` / `external` analysis and human-readable reasons), `shell-harm.ts`
  (the Guarded YOLO harm gate), `read-outside-project.ts` (read-shape proof and refusals),
  `gh-argv.ts` (GitHub CLI shapes), `command-routing.ts` (trusted-command routing). The
  `src/main/services/security/` files of the same names re-export them and bind the two facts
  the app knows through `shell-guard-environment.ts`: read-only mounts, authoritative scratch
  roots, and filesystem proof for supported symbolic links. Docker run/pull/push and Apple
  container run/image pull/image push are hard-external; read-only list/inspect/status commands
  remain sandbox-scoped.
- `github/gh-api-read.ts` and `git-fetch-origin.ts`: validation and argv construction for the
  host-side read tools `gh_api_read` and `git_fetch`; `default-branch-fetch.ts` owns the shared
  host scratch-repository fetch.
- `read-outside-grant.ts`: the thread-scoped read grant; the approval-prompt copy for it stays in
  `read-outside-project.ts` beside the other prompt formatters.
- `safety-classifier.ts`: optional model classifier used only when the OS sandbox is unavailable.
  It asks the Instruct / safety model, or the classifier connection chosen under Settings →
  Classifiers → Safety screening (`safety-classifier-profile.ts`). Both produce the same
  `ClassificationResult`; a connection's verdict is read from its probabilities (ties read as
  external), and any failure yields no verdict. Terminal-read screening (`terminal-read-guard.ts`)
  uses the same choice; through a connection it shares without asking only at P(safe) ≥ 0.80.
- `auto-approval.ts` / `auto-approval-config.ts`: deterministic shape allow-list; honoured only
  while the project sandbox is active, auto-run is on, and the workspace is trusted. Write tiers
  are additionally capped at `read` if a caller reaches the level helper without a sandbox. A
  segment that names a secret file (`secrets.ts`) is never approved, even inside the workspace,
  and `gh auth status --show-token` is not the `gh auth status` read.
- `environment-suggestions.ts` (pure counterfactual builder), `environment-evidence.ts` (decision
  log and tool-call join) and `environment-setup.ts` (offer, review, apply, undo): environment
  setup, above. `trusted-package-registries.ts` and `production-targets.ts` in `@copse/shell-guard`
  hold the two Guarded YOLO lists the harm gate reads through `host-reach.ts`.
- `tier-screening.ts`: the classifier second opinion. In Guarded YOLO it may add the confirmation
  above. In standard mode it only records a `tier-shadow` decision, in the background, for each
  shell prompt: what a local-write blend (deterministic tiers, or P(`read`/`local-write`) ≥ 0.95
  with a harm-gate allow) would have approved. The shadow record keeps a SHA-256 of the command,
  not its text. It is evidence for a later decision, and it approves nothing.
- `host-reach.ts`, `secrets.ts`, `remote-change.ts`: the Guarded YOLO ask-once rules above. The
  public command test set (`benchmarks/escalation-review/testset/`) pins every deterministic
  verdict on 782 labelled commands; `gates.mjs --check` fails on any change until the snapshot is
  reviewed and updated.
- `remote/artifact-image/`: automatic artifact-image hydration. `service.ts` (authorization,
  queue, cache), `host.ts` / `host-entry.ts` (per-job ASRT and proxy), `egress-proxy.ts`,
  `downloader.ts` / `downloader-entry.ts` (the confined client) and `policy.ts`.
- `automations/automation-service.ts`: exact schedule-owned Copse/MCP grants, the selectable
  permission catalogue, and corroboration of renderer-visible provenance against the schedule's
  main-owned latest-run record.
- `project-sandbox/`: ASRT on macOS and bubblewrap on Linux. `isProjectSandboxEnabled()` is false
  on Windows and after init failure. Copse's own subprocesses that only read the checkout (Git
  reads, including the worktree manager's `show`/`for-each-ref` probes, the file-index listing,
  fs-gateway reads) use `readOnlyWorkspaceSandboxOverlay` or the read-only fs-server overlay: the
  same read confinement with no write rules. On Linux, a writable overlay makes bubblewrap create
  empty host placeholders for missing mandatory write-deny paths (`.bashrc`, `.gitconfig`,
  `.vscode`, ...), and ASRT removes them only once no sandbox is active, so `git status` and the
  Changes pane would list them as untracked files. Every wrapped command therefore releases its
  ASRT lease exactly once when its process exits, including after a timeout.

`permission-platform.test.ts` pins the platform matrix; `permission-gate.test.ts` and
`auto-approval-config.test.ts` pin gate wiring, the sandbox auto-approval gate, and MCP decisions.
`shell-gate-replay.test.ts` replays the public command test set through the real gate under each
platform situation and pins every outcome (`benchmarks/escalation-review/testset/gate-replay.jsonl`).
Update this document and those tests with any intentional contract change.

### Approved host artifact reads

Approved outside-project read targets are added as exact files or recursive directory
subtrees, without ancestor `allowRead` entries. ASRT already allows directory metadata
traversal. A bare ancestor is a recursive subpath allow, and with the current runtime
it can also cause a late whole-home deny to hide the explicitly approved target.
Native regression coverage reads nested test artifacts while rejecting sibling reads
and writes; read consent never grants host writes or network access.

### CoreSimulator host commands and deletion

`xcrun simctl` device operations and direct `simctl` invocations use host
CoreSimulator services and follow the host-approval path, even when a pipeline
or `|| echo` masks a command failure. Help and `xcrun --find` stay contained.

Device Hub simulator deletion accepts one UUID, shuts down that device if
needed, deletes it, and reports absence only after a successful host inventory.
Deletion asks on every invocation, including with a stored Device Hub allow,
and cannot be remembered through the approval dialog. Stored blocks, read-only
runs and toolGate hooks still win. Other Device Hub actions retain their policy.

Saved local port-binding consent can be revoked under Context → Permissions → Project → Local port binding. Revocation applies to future task starts for that project; stop any already-running background task separately in Process manager. Other projects keep their own consent.
