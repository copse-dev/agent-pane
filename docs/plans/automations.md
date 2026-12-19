# Project automations

**Status: Experimental local workflow shipped.** The default-off `copse.automations` pack,
schedule editor, local ticker, **Run now**, fresh grouped tasks, bounded worktree use,
and renderer submission are implemented. The durable/headless behavior below remains planned.

> **Status update (2026-10-07).** Event triggers, delivery history, worktree hand-over between
> runs, and named failure states are now implemented on top of this prototype; see
> [Event-driven automations](event-driven-automations.md#status-update-2026-10-07) for what
> shipped and what is still open. The cron lifecycle below is unchanged except where noted inline.

This plan defines the first local prototype of Copse automations. It is a thin,
explicitly limited slice of the durable background supervisor proposed in
GitHub issue #1081 and the local/cloud split proposed in #875.

## Prototype: local cron → agent task

An enabled, project-scoped schedule contains a name, five-field cron expression,
prompt, and selected model. While the desktop app is running, a matching minute
starts a fresh task and root turn for that schedule. The thread is model-pinned
for the turn and the renderer submits its prompt through the normal checkout and
agent-run paths.

## Bounded local lifecycle

The local workflow has three invariants aimed at unattended reliability:

1. **A fresh thread per run, grouped by schedule.** Every successful trigger gets
   empty conversation context and its own task identity. Automation tasks render
   under one collapsed **Automations** disclosure per project, then coalesce under
   their schedule name. Expanding a schedule reveals timestamped historical runs;
   selecting one reveals both disclosures.
2. **A small live-worktree budget per schedule.** Every run explicitly requests
   an isolated worktree even when ordinary project threads default to the shared
   checkout. **Hand-over:** a finished run's checkout is _taken over_ by the next run of the
   same automation instead of being retained or recreated, when that is provably safe (see
   [Worktree hand-over](#worktree-hand-over)). Before creating the next task, Copse retires clean, fully merged
   checkouts and accepts already parked PR checkouts. The safe default allows one
   live worktree; a schedule author may explicitly raise the cap to 2, 3, 5, 10,
   or 25, or select **Unlimited** when independent runs should continue while older
   changes await review. Existing saved caps remain unchanged. A finite cap skips
   new scheduled triggers once full; Unlimited removes this retention cap while
   preserving checkout cleanup, safe hand-over, and the no-overlap rule. The editor
   also offers **Every minute** and **Every hour**, with a minute-of-hour selector.
3. **No overlapping turns.** A trigger that finds the schedule's latest task running
   or holding an unsubmitted scheduled draft is coalesced. It neither creates a
   thread/worktree nor queues another turn. The next matching cron occurrence may
   try again after the thread returns idle.

Attention pierces the quiet grouping without opening the entire history. If a
background automation task pauses for approval or a question, the sidebar reveals
**Automations**, its schedule, and only the affected run row. The bell stays on
that actionable row; the schedule keeps a right-facing chevron until the user
explicitly expands the older runs.

Legacy automation threads that resolved onto a shared checkout remain historical;
the next successful trigger creates a fresh isolated task. Archived automation
threads are likewise never resurrected.

The schedule authorizes submission of the configured prompt and starts with no
extra tool grants. Its editor offers an explicit, schedule-scoped allow-list for
exact MCP tools and the supported mutating Copse GitHub actions. The editor presents
the complete eligible catalogue in one filterable list, including saved tools
that are temporarily offline. Copse actions apply only to the current project
repository; an explicit `owner` / `repo` target still prompts. If an unselected
eligible tool interrupts an automation thread, the approval dialog can add that
exact tool to the owning schedule instead of making a global grant. Disconnected
MCP selections stay visible and inert until the same exact tool returns.

PR maintenance has separate opt-ins for publishing branches with pinned leases,
merging with a head SHA guard, commenting, and resolving verified review threads.
See [the maintenance tool contract](automation-pr-maintenance-tools.md).

Everything else keeps the normal permission boundary: shell commands, file
approvals, websites, sensitive-data reveals, ACP permission kinds, and model
spend cannot be represented by an automation grant. Read-only mode and blocking
hooks run before this allow-list. A checkout failure keeps the prompt as an unsent
draft; provider failures surface on the started thread, matching an interactive
submission.

Thread metadata is renderer-visible and therefore does not prove automation
ownership. Before applying a grant, main matches the claimed schedule, thread id,
and trigger time to that schedule's main-owned latest-run record. A copied or
edited metadata claim fails closed and follows the ordinary approval path.

Interactive turns retain renderer-owned streams. App-open cron turns for an inactive
project use the shared AgentDispatcher with a main-owned transcript assembler. Before
that dispatch, they execute the same first-message checkout transaction with an explicit
`worktree` choice. Checkout failure preserves the unsent prompt, marks start failure,
and never dispatches tools against the shared project checkout. Main remains the sole
transcript writer for the headless turn. After persistence settles, a completion notification
refreshes the authoritative transcript and status in any renderer that opened the project
mid-turn; the renderer never re-dispatches that completion. This does not provide
a detached runtime or device-independent execution; those remain with #1081 and #1079.

On admission or user-requested cleanup, main reconciles an earlier run's persisted
`running` status even when its project stays closed after a restart. Only a run
proved absent by the live dispatcher, native/container owners and ACP session state
becomes idle with `interruptedTurnAt`; unchanged metadata and liveness are checked
again inside the store's atomic write queue. Missing or uncertain runtime proof
keeps the run busy. Its transcript, checkout, turn epoch and spent continuation
budget remain intact. This is status repair, never replay of the interrupted turn:
normal checkout retention, no-overlap, event identity and daily limits still apply
before a future trigger can create new work.
Retained background-completion and machine-operation records are conservatively
unknown, even when their promise may already have settled. They cannot authorize
repair in a warm process; a fresh process has no such in-memory records. This
change does not introduce another runtime activity registry or alter completion
wakes, their deduplication, or continuation accounting.
An owner admitted just after the repair can still be publishing its own status.
Admission therefore rechecks liveness after the metadata read and on later
attempts involving an already-interrupted idle run. A live or uncertain owner
produces a busy admission view; it never rolls persisted metadata back over that
owner's write. Ordinary idle history and unsent drafts keep their existing recovery rules. Admission
also checks for a proven live agent owner after a prompt has returned: manual, cron
and event triggers coalesce while a dispatcher, local/ACP/container turn, or armed
background completion wake still owns work, independently of the live-worktree cap.
The supervised process registry retains an armed wake until its completion callback
settles. Ordinary dev servers and watchers do not own an agent wake: they still protect
their checkout and count against its retention cap, but permit Run now and Unlimited
repeats as before. The broader interrupted-run recovery probe remains conservative. This is an admission check only; it does not rewrite settled metadata or hide the
cleanup report that the checkout is still in use. Unknown ordinary idle history does
not become a permanent blocker merely because completion records remain in memory.

Prototype boundaries:

- local machine and local wall-clock time only;
- Copse must be running;
- standard five-field cron, evaluated once per minute;
- no missed-run catch-up, retry/backoff, cross-schedule concurrency cap, or automatic replay
  of interrupted turns;
- no webhook ingress; an app-open GitHub Actions branch-failure poller is the first event adapter;
- inactive-project cron execution requires the desktop main process; no detached runtime.

Due schedules prepare concurrently, each with a 90-second trigger deadline inside the
supervisor tick budget. A deadline releases only that attempt's schedule lock, so a
later minute or manual run may retry. Filesystem work that cannot be cancelled may
finish late, but the expired attempt cannot publish run metadata or notify the renderer;
a late-created thread remains an unsent failed-start draft rather than starting a turn.
If that failed-start marker cannot be written, the late thread is removed so it can never
look like a pending run the renderer would start.
Its completion cannot release a newer attempt's lock.

The minute clock is now a durable recurring task owned by #1081's shared supervisor;
the schedule/IPC shape remains an Automations consumer. Pack disablement cancels the
operational scheduler task while preserving schedule configuration; re-enabling creates
one replacement owned by an enabled schedule's project.

This is deliberately an **app-open automation**, not yet a background agent under the
definitions in [`background-agents-capability-map.md`](background-agents-capability-map.md):
the desktop and relevant renderer still own execution. Device-independent scheduled
work requires the shared headless-turn contract, supervisor lease, and detached runtime.

## Worktree hand-over

Before this change a finished run's checkout was removed only when it was entirely clean —
_including ignored files_. A checkout holding only `node_modules` or build output therefore
counted as retained forever, and at the default cap of one the schedule skipped every later
run behind it ("live worktree limit"). The next run now takes over that checkout when **all**
of these hold (`adoptThreadWorktree`, re-proved under the repository lock):

- it is the schedule's most recent run that still holds a checkout, that run is settled (not
  running, no unsent draft), and no terminal, background process or ACP session is live in it;
- the checkout is registered, on its branch, with no merge/rebase in flight, and has no modified,
  staged or untracked (non-ignored) file;
- its branch holds no commit beyond the base it was cut from, so nothing can be lost;
- it has no PR (those follow the parking lifecycle) and the requested base branch is unchanged;
- the project checkout is clean, so a fresh allocation would not have seeded anything this one
  lacks.

A returned ACP prompt is not proof that the checkout is unused. A self-started turn,
reported unfinished tool, cancellation acknowledgement or in-progress session operation keeps
automatic hand-over, completed-run release and PR parking blocked. Idle session disposal and
the checkout mutation share the pool's existing per-thread operation: activity is rechecked
immediately before closing the connection, and a new acquire waits until the checkout mutation
finishes. An uncertain shutdown keeps the existing pool entry through idle reaping and failed
replacement acquisition, and cannot authorize a later automatic mutation. It is not a cached
verdict: each later reap, acquire or automatic mutation asks the transport to stop again (an SSH
agent keeps its remote process group until a kill reaches it) and fails with that attempt's
reason. Once one succeeds the entry leaves the pool and the next acquire starts a fresh agent
session; a session whose process outlived a failed stop is never resumed. A replacement can be
requested by a machine wake, so it is not an implicit human override. Explicit Stop and archive
behavior is unchanged. Reaping still reports a failed shutdown after processing unrelated idle
sessions, so retaining one uncertain writer cannot prevent safe resource cleanup elsewhere.

These paths also hold the old owner's existing thread-resource fence, re-read settled metadata
and check native resources and writers of the same root before touching Git. The thread's own
terminals and background processes count wherever they run; any other writer counts only when
it is scoped to the checkout or a path inside it. An ancestor-scoped writer, such as a local
terminal in the home directory that holds `~/.copse/worktrees`, and an unscoped one, such as an
MCP call, contain every checkout and do not block. Completed native background records and their
retained logs do not by themselves block a later clean run; their existing running-process policy
remains unchanged. This adds no permission, continuation grant, cap increase or automatic replay.

PR parking records a PR the turn created (`gh pr create`) in the thread's metadata as soon as
the turn reports in. Only the Git change waits, while the thread is running or an automation
run's draft has not started; an ordinary chat's unsent draft is editable text and defers
nothing.

The same-root writer check is advisory: this is not a global checkout-writer mutex through
awaited Git operations. A foreign-thread or unscoped writer that starts after the last check is
outside this ACP-specific guarantee. The old owner's resource fence and ACP pool operation,
unlike that advisory check, remain held through the checkout mutation.

The result is meant to be indistinguishable from a fresh allocation: every ignored file is
deleted (confined to the checkout's real path), the branch and tree move to the current base
tip with `git switch -C`, the checkout is `git worktree move`d to the new thread's path (paths
are derived from the thread id), and ignored project files are re-cloned exactly as for a new
checkout. Nothing a previous run wrote — including a `.env` it created — survives. The branch keeps
its name; the old thread's checkout is recorded as retired. Hand-over never relaxes the cap: at
most one checkout is handed over per run, and one that cannot be inspected counts as retained.

Failure behaviour: an ineligible checkout is left untouched and the run allocates a fresh one.
After the move, errors are surfaced rather than masked; the checkout then sits at the new
thread's path, where `recoverUnpersistedWorktree` reclaims it on retry, so it is never an orphan.
Known limit: if the hand-over is refused _after_ the cap check admitted the run (the checkout
changed in between), the run allocates a fresh checkout and the schedule briefly holds one more
than its cap; the next trigger then sees both and skips until one is resolved.

## Failure states

Each way an unattended run can stop is a named code (`AutomationFailureCode`) with a plain
message and one remedy, shown in the Automations manager and in Activity:

| Code                | When it is recorded                                                           | Shown                                               |
| ------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------- |
| `approval-stalled`  | An approval/question of an automation run unanswered for 15 minutes (derived) | Activity row + detail                               |
| `worktree-failed`   | Checkout preparation threw before the run started; the prompt stays a draft   | Run thread, Activity, manager row (via main)        |
| `no-model`          | Start/turn error naming a missing or unavailable model                        | Run thread, Activity, manager row                   |
| `auth-expired`      | Turn failed with a 401/credential error                                       | Run thread, Activity, manager row                   |
| `container-missing` | Error text names an unavailable container engine (see below)                  | Same as above                                       |
| `scheduler-stopped` | The supervisor task that fires schedules and polls events failed or blocked   | Manager banner and an Activity notice, all projects |
| `unknown`           | Anything else that ends a run in error                                        | Activity ("Run failed — open the run")              |

Honest limits: runtime failures (`no-model`, `auth-expired`, `unknown`) are classified from the
error text and recorded on the thread, so the manager sees them only while that project's threads
are loaded; start failures are also reported to main and survive with the project closed. A cron or
event _trigger_ cannot dispatch into a container today, so `container-missing` can only appear if
an error message names the engine; container runs have their own error surface.

## Beyond cron: trigger adapters

PR/ticket events, CVE advisories, alerts, webhooks, and chat/mobile requests are not extra
fields on `AutomationSchedule`. They normalize to the supervisor's authenticated,
immutable trigger envelope and select a registered workflow/profile. Delivery is
deduplicated and auditable; the trigger authorizes enqueueing that workflow, never
arbitrary tool access. App-open polling can be an early adapter, while always-available
ingress waits for the detached worker/control-plane phase.

## Pack boundary

### Integrated editor

The side cog opens a menu with **Automations** and **New automation…**. The
adjacent Settings label remains a direct shortcut. Both menu actions mount the
same project-scoped editor used in Settings in a native modal, with an explicit
plugin enable/disable action. Changing enablement preserves an unsaved draft.
Sidebar automation setup links use this modal too; the modal closes if the active
project changes. No second store, scheduler, or form is introduced.

The first-party plugin declares `automation-manager` in the level-3 `app-dialog`
slot. The host only exposes this shipped view when the matching first-party
declaration is present. Like Settings, configuration is reachable while disabled;
the plugin flag continues to gate scheduled execution and Run now.

Acceptance criteria:

- The side cog opens the automation list or a new automation form without opening Settings.
- Settings and the modal edit the same project-owned schedules using the same editor.
- Plugin enablement preserves an unsaved draft; disabled plugins cannot run automations.
- Sidebar setup links open the named schedule in the modal, and project changes close it.
- Focused Electron coverage saves cog-menu, creation, and management screenshots.

### Ownership

`copse.automations` is a default-off first-party pack. The pack owns atomic
enablement, a level-3 `settings-pack-detail` UI declaration, and its namespaced
storage declaration. Host code owns the clock and thread-store write; renderer
code owns the project/model-aware editor and dispatches due prompts through the
existing interactive agent controller. This follows the two-capability-tier
decision in `hooks-and-feature-packs.md`: a user pack cannot ship an in-process
scheduler or arbitrary renderer code.

Disabling the pack stops new triggers but preserves schedules and already-created
threads. History never consults live pack registration (decision 17).

## Verification and model comparison

The current model-comparison harness compares two reviews of a working Git diff.
That is useful after an editing automation, and the existing global
`modelComparisonAutoOnReview` path still applies when the automation changes
files. It is not yet a general verifier for issue triage, documentation freshness,
or roadmap classification: those tasks need two independent task results plus a
judge over structured evidence, not two diff reviews.

Do not silently turn on billable comparison for schedules. The existing comparison
approval is interactive and remembered per thread; an unattended trigger cannot
answer it. A future per-schedule verification policy must therefore capture an
explicit model/cost budget when the schedule is saved, run the two workers with
separate read contexts, judge a schema-validated result, and record agreement,
disagreement, evidence, and spend in the schedule thread. Until that contract
exists, prompts may request the existing comparison tool, but the normal approval
boundary remains in force.

## Studio read-only CI pilot

This experimental recipe is off by default and starts with no repositories.
It watches only the canonical `main` branch on GitHub.com, using the existing
Copse Event automations editor. It is not a PR watcher and does not use the
normal agent loop.

1. Sign in to GitHub CLI with access to read Actions metadata and logs for the
   selected repositories. No model or model server is required.
2. Start your Copse build with the following process environment, replacing
   the example with the exact repositories and `main` push workflows you
   want it to watch. The list can contain up to four repositories and one
   workflow file per repository. Missing or invalid configuration enables none.

   ```sh
   export COPSE_READ_ONLY_CI_PILOT=1
   export COPSE_READ_ONLY_CI_TARGETS='[{"slug":"example/project","workflow":".github/workflows/ci.yml"}]'
   ```

   For the Copse/Vetch Studio pilot, the entries are
   `copse-dev/agent-pane` with `.github/workflows/ci.yml` and
   `jonathanKingston/vetch` with `.github/workflows/verify.yml`. These are
   examples, not product defaults.

3. Enable the existing Automations feature. In each matching project, open
   **Event automations** and save a disabled **When CI fails on a branch**
   automation. Choose branch `main`, leave the pull request field empty, and
   put exactly `@copse/read-only-ci-v1` in the prompt. Name it **Studio CI
   assistant**. The normal model control does not affect this report.
4. Use **Test match** to verify the GitHub branch connection without firing a
   turn. Review the selected scope, then enable the automation when ready.
   Existing completed runs are baselined; a new actionable failure appears as
   a settled thread in the project's Automations group. Paired clients can
   read it like other threads. There is no e-mail, external notification or
   GitHub comment. Pause the automation or remove the process flag and restart
   Copse to stop it.

The pilot checks the current GitHub commit and latest completed workflow
attempt before surfacing a report. It recognizes dependency, formatting, compiler
and test failures and uses a generic report when no supported diagnosis is
available. It calls a job timed out only when GitHub’s structured job status
says so. Cancelled and superseded runs do not create reports. It reads only
bounded logs for known failed jobs; raw logs, unknown job names and credentials
stay outside the transcript and any model request. No unattended permission,
repository writes, checkout, shell command execution by the model, or third-party
delivery is added.

Optional: set `COPSE_READ_ONLY_CI_MODEL_RANKING=1` before launching Copse to try
Muse Glimmer 1.5 as a tie-breaker when multiple known log diagnoses are present.
Run `muse-inference pull glimmer_1_5`, then
`muse-inference serve --host 127.0.0.1 --port 18160`. Keep the endpoint on
loopback, not the LAN. The model can only choose a predefined diagnostic by
index. If the model is unavailable or its answer fails validation, Copse uses
the deterministic report; it does not retry the GitHub reads to wait for a model.

Local validation can exercise the Branch CI polling path with
`pnpm test -- branch-ci-automation-service read-only-ci-pilot` without GitHub
writes or starting a real model. **Test match** is a preview, not a live replay
of past failures; it won't manufacture a report from the last failed run.
