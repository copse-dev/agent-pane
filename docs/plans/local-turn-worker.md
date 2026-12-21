# Local turn worker: turns that outlive the app

**Active.** Quit hand-off and desktop reattachment shipped in
[#4489](https://github.com/copse-dev/agent-pane/pull/4489) and
[#4492](https://github.com/copse-dev/agent-pane/pull/4492). The resident host became the
default in [#4673](https://github.com/copse-dev/agent-pane/pull/4673), followed by
[host-owned background tasks](https://github.com/copse-dev/agent-pane/pull/4681).
The early slices below describe the route to that deployment. See the
[worker roadmap](harness-worker-roadmap.md) for the current protocol and lease limits.

## The problem left after the restart continuation

Today, after the continuation and the lease:

- **Closing the window** mid-turn detaches it on every platform (`window-detach.ts`). The app
  keeps running until the turn ends.
- **Quitting, crashing or installing an update** still ends the turn. The next launch
  continues it once from the saved history.

The gap is the time between those two events. A quit at 6 pm with the next launch at 9 am
means the work waits all night. This plan keeps the turn going through a quit, without
hosting external CLIs, by running Copse's own loop in a process that is not the app.

## What runs where

```text
 Copse.app (Electron main + renderer)          copse turn worker (one per handed-off turn)
 ────────────────────────────────────          ──────────────────────────────────────────
  user sends ─► AgentDispatcher                 Electron binary, ELECTRON_RUN_AS_NODE=1
                 │ takes writer.lease            running dist/main/turn-worker.js
                 ▼                               │
  quit / update ─► turn stops, lease released    ├─ takes writer.lease (epoch +1)
                 │                               ├─ AgentDispatcher + TurnTranscriptWriter
                 └─ spawns worker (detached) ──► │   write the thread store as usual
                                                 ├─ approvals: deferred (unattended)
  next launch ─► sees live lease held by worker  └─ turn ends ─► lease released, exit
                 ├─ shows the thread as running
                 ├─ follows the thread's files
                 └─ reloads it when the lease is released
```

The worker is the packaged Electron binary with `ELECTRON_RUN_AS_NODE=1`, so it needs no
second runtime and is signed with the app. Its bundle is electron-free, like the container
worker (`dist/main/thread-container-worker.cjs`), which already proves the agent stack loads
without Electron.

## Decisions

1. **One worker per handed-off turn, not a resident daemon.** It is started for one thread
   and exits when that turn ends. There is nothing to supervise, upgrade or shut down. A
   resident daemon (`client-server-split.md` step 4) can replace it later behind the same
   lease and attach contract.
2. **Hand-off happens at a turn boundary.** A live provider stream cannot move between
   processes. On quit the desktop stops the turn as it does today. The worker then runs the
   same restart continuation a relaunch runs after a crash (`INTERRUPTED_TURN_CONTINUATION`,
   budget-charged, once per interruption). So the worker reuses semantics that are already
   reviewed, rather than inventing a second resume path. A quit that hands off is recorded
   as `hand-off` in `last-run.json` (hooks plan decision 5), so a turn no worker took, because
   the worker declined it or never started, is continued by the next launch instead. Only a
   quit the user confirmed hands off: a signal (Ctrl+C on `make run`, SIGTERM), a fault quit,
   or a close the dialog let through unanswered (the renderer went away, two minutes passed, or
   the window was already detached) has nobody to confirm it, so it stops the run and is
   recorded as `quit`. A worker told to end (SIGTERM, SIGHUP, SIGINT) runs the same teardown
   before it exits; a SIGKILLed worker cannot, and what its turn started runs on in its own
   process group, as after a SIGKILL of the app.
   The worker runs only Copse's own loop. A thread on an external coding agent (ACP) or a
   remote agent is left for the next launch, because the worker could not stop that agent or
   the processes it starts once it exits.
3. **The writer lease is the only ownership signal.** The desktop releases the lease when its
   turn stops, and the worker takes it before writing. A desktop that relaunches while the
   worker runs finds the lease live, so its own boot continuation gets `AgentTurnBusyError`
   and skips the thread. The renderer must not stamp `interruptedTurnAt` on a thread whose
   lease another live process holds.
4. **The worker reads the profile and never writes shared stores.** `config.json` (settings,
   projects) is one JSON file that each process caches and rewrites, so two writers would lose
   each other's changes. The worker loads settings and projects read-only, and writes only
   inside the thread directory it holds the lease for.
5. **Credentials come from the keyring cipher.** API keys sealed with the shell-neutral
   keyring cipher (`keyring-cipher.ts`) open without Electron. A key still sealed by
   `safeStorage` cannot be read. In that case the worker exits without taking the lease, and
   the next launch continues the turn as it does today.
6. **Unattended approvals defer.** Nobody is watching the worker. Anything the permission
   policy would ask about is deferred with the existing deferral mode (`deferral-mode.ts`,
   used by scheduled automation runs), not approved. The deferred items surface on the thread
   when the desktop returns (`deferred-approvals.md`).
7. **Opt-out setting.** `continueTurnsAfterQuit` turns the hand-off on. It defaulted to off
   until Settings offered the switch ("When Copse closes", in Agent settings) and Stop
   reached a worker's turn, and is on now. With it off, quit behaves as in the
   restart-continuation PR. It covers container runs as well as turns.
8. **Never for an update that changes the store format.** The worker must not run against a
   thread store whose format is newer than it understands. The worker is the quitting app's
   own binary, so this only matters if a later change starts workers from another version.
   _Not implemented yet:_ the store has no format version to compare, so the guard lands
   with the first format change. Until then a quit that installs an update (a downloaded
   update installs on any quit, and "Restart now") starts no worker at all: the updater
   replaces the binary a worker would run from, and the relaunched version continues the
   turns itself.

## Slices

### W1: worker entry, run one continuation headless

- `src/main/services/turn-worker/turn-worker-entry.ts`, bundled to `dist/main/turn-worker.js`.
- Arguments: profile directory, project id and thread id. It boots the profile read-only:
  the store backend, the keyring cipher and settings.
- It runs the restart continuation for that one thread through `resumeInterruptedTurns`,
  with a dispatcher whose transcript sink is the main-owned `TurnTranscriptWriter`. The lease
  comes from the dispatcher's default `claimWriter`.
- Logs to `<profile>/logs/turn-worker-<thread>.log`. Exits 0 when the turn ends or the thread
  is not resumable, and non-zero on a boot failure.
- _Exit gate:_ a unit test that bundles the entry, runs it with Node against a seeded temp
  profile and the mock provider, and finds the continuation and its answer on the thread's
  spine, the lease released and the thread `idle`.

### W2: hand off on quit

- `cleanupBeforeQuit` reads the dispatcher's active turns (`activeTurns()`) before it stops
  them, and once the transcripts and the write queue have drained it spawns one worker per
  turn (`turn-worker-launch.ts`): detached, `stdio` to the log, `unref()`. Which of them
  can continue is the worker's call, through the same `resumeInterruptedTurns` filter
  (side chats, automations and explicit-agent turns are left alone).
- Skipped when the setting is off. Decision 8 has nothing to compare yet.
- _Exit gate:_ e2e. Quit mid-turn, assert a worker process holds the thread's lease and the
  continuation reaches the thread's files while no app is running.

### W3: reattach on launch

- `ForeignTurnFollower` (`foreign-turns.ts`) finds running threads whose live lease another
  process holds. `agent:running-thread-ids` includes them, so the renderer's
  `resumePendingQueues` leaves them `running` instead of stamping them interrupted.
- Main repaints a followed thread from disk every two seconds through the existing
  `agent:transcript-snapshot` channel, and once more after the lease is released, which
  settles it.
- The boot continuation skips followed threads, and the dispatcher would refuse them anyway
  (decision 3).
- _Exit gate:_ e2e. Relaunch while a worker runs, see the thread running with output
  arriving, then settling with no Retry card and no second continuation.

### W4: attach and stop from the desktop

- The worker first checks, from the read-only profile and the thread files, that it would
  continue the thread at all (the resume rules and the model checks above). Only then does it
  take the thread's lease, before its slow boot, so an app relaunched meanwhile follows it
  instead of continuing the turn too; a thread the worker declines is never held.
- The turn runs under that same claim, and the worker gives the lease back only after the
  turn's last write has landed and its socket has closed, so nothing else starts on the
  thread under that write.
- From the takeover until it exits, the worker serves the thread on a local socket (`turn-worker-socket.ts`): a
  Unix socket under `<profile>/run/` (a named pipe on Windows), named by a hash of the profile
  and thread, newline-delimited JSON. `attach` replies with the turn's runtime snapshot and
  then streams every stamped chunk, the same order an in-process turn reaches the window.
  `stop` aborts the turn as Stop does in-process. A stop that arrives during the boot is
  kept: the continuation then never starts, and the thread is settled interrupted, so the
  window offers Continue.
- The app's follower attaches to that socket and forwards into `agent:transcript-snapshot`
  and `agent:chunk`, so a handed-off turn streams live. Without an answer there (an older
  worker, or one just starting) it repaints from disk as in W3. A window reload re-sends
  `attach`. Stop on a followed thread goes to the worker; pressed before the worker answers,
  it is sent as soon as it does. A thread whose worker died without releasing its lease is
  settled interrupted rather than left spinning.
- Not covered by e2e yet: a live attach needs a worker turn slow enough to outlast a
  relaunch, and mock scenarios live in the app process.

### SSH hosts

A turn on an SSH project needs nothing new to be handed off: its tools already reach the host
through the OpenSSH transport, which connects on first use. The worker reads the saved hosts
from the read-only profile and opens the connection itself, on the same per-host control
socket the app uses (`ssh-paths.ts`), so whichever process comes second reuses the master
instead of authenticating again. `turn-worker-ssh.test.ts` pins this with the e2e suite's stub
`ssh`: a cut-off turn on an SSH project lists the remote directory from the worker.

- **Password and passphrase prompts fail closed.** The askpass bridge lives in the app, and
  the worker serves none. The worker also drops the user's own `SSH_ASKPASS` and sets
  `SSH_ASKPASS_REQUIRE=never` before anything connects (`worker-environment.ts`), so a host
  that needs a typed secret fails the turn's first remote command instead of opening a system
  password dialog nobody expects. Key, agent and a still-live master all work.
- **The master outlives the worker,** as it outlives the app today (`ControlPersist`, four
  hours), so the relaunched app picks it up without a new handshake.
- **Remote commands do not.** Before it exits the worker runs the app's quit teardown, which
  kills the remote process groups of the background commands it started while the master is
  still up, so nothing it started keeps running on the host unseen.

### Later

- A resident daemon (`client-server-split.md` step 4) replaces per-turn workers. The turn
  host below is most of the way there for turns.
- A worker on another machine (`cross-device-harness-offload.md` O2).

## Every turn in a turn host

The hand-off above covers a quit the user chose. A crash of the app, a renderer fault that
takes main down, or a `kill` still cuts the turn off, and the next launch continues it once.
This part runs every turn outside the app from its first step, so the app going away, for any
reason, never interrupts one.

It is phase R1 of `harness-worker-roadmap.md`, the local box of the shared harness worker in
`cross-device-harness-offload.md`: one
bundle that owns a thread's turns under its lease, with windows and the phone attaching to it.
The host's protocol is written for any transport, so the same verbs (dispatch, attach,
decisions, store writes) later reach a worker on an SSH host, in a container or on a cloud
machine over a forwarded socket. Moving the worker off this machine, hosting external agents
in it, and folding container runs into it are separate steps, not part of this one.

```text
 Copse.app (Electron main + renderer)                copse turn host (one per profile)
 ────────────────────────────────────                ───────────────────────────────────
  agent:run ─► TurnRouter                             Electron binary, ELECTRON_RUN_AS_NODE=1
                ├─ host can run it ── dispatch ────►  dist/main/turn-host.js
                │                                     ├─ booted once: sandbox, registry, MCP
                └─ otherwise: AgentDispatcher         ├─ AgentDispatcher, one lease per thread
                   in main, as today                  ├─ TurnTranscriptWriter writes threads
                                                      │
  ForeignTurnFollower ◄──── chunks, snapshots ─────── ├─ serves every thread it runs
  approval dialog     ◄──── approval / askpass ────►  ├─ asks the attached app, else defers
  Stop                ───── stop ─────────────────►  │
                                                      └─ no app and no turn for 10 min ─► exit
```

### Decisions

1. **One resident host per profile, not a worker per turn.** A worker boots the sandbox, the
   tool registry, plugins and MCP servers before its turn starts, which takes seconds. Paid
   on every message, that is a visible delay. The host pays it once: the app starts it at
   launch, in the background, and routes turns to it once it answers. It serves every thread
   on one socket (`<profile>/run/turn-host.sock`) and keeps the per-thread writer lease, so
   W3 and W4 (follow, attach, stop) work unchanged against it.
2. **The app never waits on the host, and a turn runs at most once.** A turn sent before the
   host answers, a thread the host cannot run (`workerCannotRun`: ChatGPT-plan models,
   external and remote agents), or a host that failed to start, runs in main as today.
   Routing is per turn, and a turn never moves between processes mid-stream. Once a turn has
   been sent, though, falling back is only safe if the host provably never ran it, so
   ownership follows these rules:
   - Every `dispatch` carries an operation id the app chooses. The host remembers each id it
     has seen, and a repeat of one gets that operation's state, never a second run.
   - When the host holds the thread's lease, and before the turn starts, it writes a dispatch
     record (`host-dispatch.json`: operation id, `claimed` or `ended`) into the thread
     directory, under that lease. It marks the record `ended` after the turn's last write.
   - The app runs the turn in main only on an explicit `refused` for that id.
   - Any other silence (the line drops, the host dies) before an answer is resolved by
     asking, never by assuming. The app reconnects and sends `status` for the id. If no host
     answers, it reads the thread's dispatch record:
     - A record with the id means the host took the turn. If the host is gone, the thread is
       settled interrupted through the existing follower path, which offers Continue.
     - No record, with the host process gone, means the host never claimed the thread, so
       the app runs the turn.
     - If the host is neither reachable nor provably gone, nothing runs. The thread settles
       interrupted, and Continue is the user's call.
3. **Same protocol, more verbs.** The W4 socket gains `dispatch` (an `agent:run` request:
   project, thread, payload, operation id), `status` (an operation's state by id),
   `approval` and `approval-answer`, `askpass` and
   `askpass-answer`, and `staged-diff` and its answer. `attach`, `chunk`, `snapshot` and
   `stop` are as in W4. The renderer is unchanged: the app's follower turns host chunks into
   `agent:chunk` and `agent:transcript-snapshot` as it already does for a handed-off turn.
4. **Interactive while watched, deferred while not.** The host's approval handler
   (`runWithApprovalHandler`) sends the request to the attached app, which shows the usual
   dialog and answers. With no app attached, it defers as an unattended worker does
   (decision 6). A request pending when the app goes away is deferred then, and an app that
   attaches later gets the pending requests replayed, the same as
   `agent:replay-pending-decisions` today. Staged diffs and SSH password prompts follow the
   same rule, which closes the gap where password-only SSH hosts fail in a worker.
5. **The app owns shared stores; the host asks it.** Decision 4 still holds: the host never
   writes `config.json`. While attached, a write a turn makes to a shared store (settings,
   projects, memory, todos) is sent to the app, which applies it only where the host write
   allowlist takes it (H4); a grant or a key is never saved from a host. With no app, it is
   kept for the next app and logged. Writes the app makes reach the host as a
   `profile-changed` notice, and the host re-reads the profile before its next turn starts.
   Settings that change the registry (plugins, MCP servers, custom tools) rebuild it between
   turns, never under a running one.
6. **Versions match or the host retires.** The app and host exchange their versions on
   connect. An app that finds a host of another version (an update was installed) sends it
   no new turns. That host finishes the turns it has and exits, and the app starts its own.
   An update install waits for the host's running turns as quit already waits for the
   hand-off (decision 8), since the updater replaces the binary the host runs from.
7. **Quit is a detach.** With every turn already in the host, a confirmed quit just closes
   the socket. The per-turn hand-off (W2) stays for turns that were running in main.
   Signals, faults and update installs stop the host's turns as they stop handed-off ones,
   and with `continueTurnsAfterQuit` off, quit stops them too.
8. **Off by default until the relays land.** The setting `turnsRunInHost` routes turns to
   the host. It started in Experimental; a crash mid-turn was shown not to interrupt the
   turn in an e2e that kills the app's main process (`tests/e2e/turn-host.e2e.ts`, H5), and
   since H6 its switch is in Settings → Agent ("When Copse closes", "Run each turn in a
   background process"). It stays off by default until a host turn can use what only the
   app has today (H6, below). Settings saves only the switches a user changed, so when the
   default flips, a profile that never touched it gets the new default and one that saved
   it keeps its choice. An SSH project's turns go to a worker on its host
   (`harness-worker-roadmap.md` R3) only with a switch of their own, `sshTurnsRunOnHost`
   (Experimental), off unless turned on: flipping the local default will not install a
   worker on every SSH host, where background commands do not run yet, and turning the
   local switch off and on again never turns it on. Before H6 the one switch, saved on,
   meant both, so at launch a profile without the new
   setting gets it once, on only if it had saved the old switch on. With it off, those
   turns run in this computer's host, reaching the SSH host as an in-app turn does.

### Slices

- **H1, the turn host.** `turn-host-entry.ts`, bundled to `dist/main/turn-host.js`: boots
  once, serves `dispatch`, `attach` and `stop` for many threads, and exits when idle with no
  app attached. It keeps the dispatch records and answers `status` (decision 2). Approvals
  defer for now. _Exit gate:_ the bundled host, started against a temporary profile with the
  mock provider, runs two turns on two threads to completion with the leases released, and
  a repeated `dispatch` of an operation id runs nothing.
- **H2, route turns.** The app starts the host at launch when the setting is on, the
  follower attaches to it, and `agent:run` sends eligible turns to it, falling back to main
  under decision 2's rules. _Exit gates:_ e2e: with the setting on, a turn streams into the
  window from the host, and Stop ends it. Unit: a line dropped after `accepted`, both with
  the host finishing the turn and with the host killed mid-turn, never runs the turn in
  main.
- **H3, interactive approvals** over the socket, with replay on attach. A host turn no
  longer defers its prompts: each one goes to every attached app, waits however long no
  app is attached, and is asked again of an app that attaches. _Exit gate:_ e2e of an
  approval answered in the window for a host turn; it needs the mock scenarios in the
  host, so it lands with H5's harness, and unit tests cover the line until then.
- **H3b, staged diffs and SSH prompts** for host turns, on the same prompt line. A staged
  edit shows in the thread's diff panel; deciding it there answers the host, which applies
  it, so it is written once, where the turn runs. Unlike an in-process turn, the host turn
  waits for that decision before it goes on. SSH questions reach the window through the
  host's own askpass socket, apart from the app's, and the askpass lease carries the turn's
  prompt handler to them. Remembering an SSH secret is not offered for host turns until H4.
- **H4, shared stores and profile changes** (decision 5). Built. The audit found three
  shared stores a process opens (`openPersistentStore`): `config` (projects, workspace and
  other app state), `settings` (which also holds the grants a remembered approval saves,
  through `updateSetting`) and `ssh-credentials`. A turn's own records (transcript, meta,
  dispatch record) are per-thread files already, its todos live in memory for the run, and
  project memory is files in the project. So:
  - A host turn's write to `config` or `settings` reaches the app as `store-write`. Nothing
    on the line proves who sent it, so the app saves only what
    `host-store-write-policy.ts` allows (#4617), through `storageSet` or `setSetting` (with
    the setting's schema): caches (`modelCardProbeCache`, `openRouterPricing`), a thread's
    own session records, and, checked against what each holds, a schedule's run record, a
    new subthread under its parent (reserved for a thread the project does not have yet, and
    committed once it has it), and the models a probe found for an existing ACP agent.
    Keys are matched in their plain spelling only. Everything else is refused and logged:
    keys (`apiKey`), every grant and permission setting, and anything that widens what runs.
    With no app attached a write waits on disk for the next app of the host's version, which
    is sent it when it attaches (`harness-worker-roadmap.md`, R6 step 1); the host keeps and
    reads back only what the app would save. The host then sends `attached`, and the app's
    link counts as connected only once it has it, so an app that waits for the link reads
    the profile with those writes saved.
  - So remembering an answer is not offered for host turns, as remembering an SSH secret
    already is not, and neither is keeping a folder readable for the project. Grants the
    host keeps in its own memory stay: reads outside the project allowed for the chat, and
    a command's turn-tree lease. Having the app save the remembered grant itself, from the
    answer given in its window, is the follow-up.
  - A write to `ssh-credentials` is refused.
  - Every write the app makes sends `profile-changed` (once per tick). The host reads the
    profile again before its next turn starts, under every store already open, and drops
    their cached values.
  - A read-modify-write a host turn makes (`updateSetting`) starts from the profile as the
    host last read it, so it can overwrite an app change made since. The window is one turn
    wide, because the host rereads before each turn.
  - Settings that change the registry (plugins, MCP servers, custom tools) are reread, but
    the registry is not rebuilt yet.
- **H5, crash proof.** Built. e2e scripted scenarios are set in the host too, over an
  e2e-only `test-scenario` verb. `tests/e2e/turn-host.e2e.ts` kills the app's main process
  mid-turn, relaunches and sees the turn finish once with no Retry card, and answers a host
  turn's approval in the window. It found the follower missing a turn the host took before
  writing its running status; the link now hands the follower the taken thread directly.
- **H6, built, off by default until the relays land.** Run with the setting on, a sample of e2e specs found these that pass
  with it off and fail with it on. Fixed:
  - A host turn's tool card showed `done` while its command still ran (`tool-activity-icon`):
    a host left by an earlier spec served the next with its stale profile. The e2e launcher
    now stops the profile's host whenever it applies a new fixture.
  - Over-limit command output (`agent-tasks-terminal`): a host turn's live command output now
    reaches the window's terminal pane (`shell-output`).
  - A parent turn's subthreads (`subthread-orchestration-recovery`): the window submits a
    prompt to another thread, and the host had none. The host now asks the attached app's
    window over the prompt line (`thread-prompt`), replayed on attach and cancelled by Stop.
  - A quit the user chose (`foreground-shell-quit`): a quit that keeps no turns stops each
    host turn as a quit, not a user Stop (`stop` with `reason: 'quit'`), so it stays
    `running` on disk and the next launch offers Retry. The quit waits up to 10 s for those
    turns to end, their commands drained.
  - A crash no longer needs the app's restart continuation (`reopen-turn-recovery`), which
    now pins the setting off to keep covering it.

  - A prompt sent right after a Stop (`close-confirm`): the follower kept counting the
    stopped host turn as running until its next two-second check, so the window queued the
    prompt behind it. The app now has the follower check the thread as soon as the host says
    the turn ended. Looking into it also found a Stop pressed just after Send lost: it
    reached the host while the turn was still being checked, before its run existed. The
    host now keeps a Stop for a turn that is starting and aborts the run as soon as it
    begins.
  - **Background tasks** (`foreground-shell-yield`). A background command a host turn
    starts (`run_shell` with `yield_after_ms`, `run_background`) runs in the host, while
    its task record, the Background tasks control and cancelling are the app's. The host's
    supervisor (`host-task-supervisor.ts`) asks the app to adopt, complete, fail and cancel
    each task over the prompt line (`task-call`), replayed on attach as approvals are; the
    app answers through `host-task-records.ts`, which records only a background command
    for the thread whose turn asks, on its own terms (agent provenance, approved again on
    wake, one attempt), and answers a replayed adopt with the task it made before, and
    sends later changes back
    (`task-changed`), so a cancel from the control stops the command in the host. The
    app's startup reconciliation asks the host about each running task (`process`
    `alive`) before it fails one as lost, and a task the host says it holds is the host's
    again. The questions go out together, and a host on the line that gives no answer
    within 5 seconds keeps the task running for now, so a stuck host cannot hold up the
    supervisor's start; its late answer, if it does not hold the command, fails the task
    then. An app with the switch off attaches to a host whose lock file
    (`turn-host/host.pid`) is there, so a host still running commands from before the
    switch was turned off hands them over too.

  With no app attached, the host keeps the command running and its task calls wait for
  the next app, as approvals do (decision 4): nothing about the record is decided without
  the app that owns the store. While a call waits the host stays up, and it answers
  `alive` for a command that has exited but whose outcome the app does not have yet, so a
  relaunched app keeps that task running until the replayed call settles it and the
  turn's completion wake runs in the host. The exceptions: a scheduled run fired while
  Copse is closed fails its background command at once (R6), and a host told to stop
  (signal, quit that keeps no turns) cancels its commands with a time limit and exits,
  after which the next app fails the tasks as lost. A host of another version retiring
  after an update is still asked about its own commands, since it speaks the same line,
  and sends its waiting calls to the updated app once it attaches; it stays while a
  command runs, a call waits or the app holds one of its tasks as running, for at most 30
  minutes. Then it stops the commands still running, tells the app their tasks failed
  (waiting up to a minute for that), and exits. Once it has left the line, the updated
  app reaches or starts a host of its own version, rather than running turns in the app
  for the rest of the session.

  _Since `desktop-shell-client.md` step 2_ the host records its turns' tasks itself, in its
  own part of each project store, and the app reads and cancels them over the line. The task
  calls above remain only for a host of an earlier version. A host's native workers are
  recorded the same way, which closes the "native worker tasks" gap the H6 relay notes list.

  - Staged edits (`staged-diff-ui`, `git-changes-image`, `git-changes-popout-proposed`,
    `activity-interrupted-run`, `agent-eval-maintenance`): a host turn staged its edits
    with the inline resolver, which held the turn until each was decided. The host now
    leaves them for review as the app does (`runWithStagedDiffReviewer`), applies a
    thread's decisions one at a time, and runs the acceptance wake in the host once they
    are done.

  So H6 is built, and the switch stays off by default until three relays land. Each lets
  a host turn reach something only the app's process has:

  - **Browser tools.** The agent's browser opens an Electron window
    (`browserPlatform.createWindow`), which the host cannot. Specs: `browser-form-entry`,
    `browser-permissions`, `browser-preview-tool`, `browser-session-restore`.
  - **Canvas sink and mirror.** Canvas and explainer artefacts reach the window through a
    sink and mirror that only the app sets (`canvas-dispatch.ts`). Specs:
    `canvas-artefact-refresh`, `canvas-background-parity`, `canvas-blocked-scripts`,
    `mermaid-diagram`, `thread-explainer`, `thread-explainer-drawing`,
    `thread-explainer-scenes`.
  - **Native steering.** The host dispatcher runs with `nativeSteering: false`, so a
    message sent to a running turn queues instead of steering it. Spec:
    `native-parent-steering`.

  These specs also fail with the switch on and are not classified yet:
  `acp-edit-audit-git-state`, `acp-kindless-command-approval`, `apply-patch-card`,
  `custom-agent-skills`, `footer-branch-status`, `guarded-yolo`, `mobile-controls`,
  `native-isolated-workers`, `native-readonly-workers`, `plugin-client-approvals`,
  `project-port-grant-revoke`, `send-now-preserves-shell`, `terminal-read-coverage`,
  `thread-terminal-rename-archive`, `tool-argument-error`, and possibly
  `light-contrast-controls`. The follow-up that flips the default lands the relays and
  these fixes, with the whole suite passing with the switch on.

  Specs that cover the app's own path pin the switch off, so they keep covering it after
  the flip: `reopen-turn-recovery` (the restart continuation after a crash),
  `continue-after-quit-visuals` (the per-turn hand-off at quit), `turn-host-schedules`
  (a host the quit starts) and the second and third cases of `turn-host-mobile`. The
  host's own specs (`turn-host`, `turn-host-acp`, the first case of `turn-host-mobile`, and the SSH specs `ssh-turn-laptop-closed` and `ssh-turn-host-acp`)
  turn it on.

  The e2e seed helpers stop the profile's host before they write a new profile, since the
  host outlives each spec's app and would serve the next one with what it read before.

- **C3** (container runs, below) lands alongside, so a run that ends with no app is
  recorded in its thread straight away.

## Container runs

A container run (`thread-in-container.md`) already keeps Copse's own loop off the desktop: the
agent runs in the guest. What still ties the run to the app is its host side, all of which
lives in the app's main process today (`runThreadInContainer` in `thread-container.ts`):

- the guest's stdio link, from `docker start --attach --interactive`. It carries the egress
  broker's framed connections and the one-time key hand-over (`egress-link.ts`, decision A17).
- the egress broker that dials the allowlisted origins for the guest (`egress-broker.ts`).
- host inference: the provider the guest's model calls are proxied to, built in the host so an
  OAuth token never enters the guest (`host-inference.ts`).
- the wait, the wall-clock deadline, carry-out (`git fetch` of the guest's bundle), teardown and
  `record.json`.

When the app quits, the stdio pipes close, so the guest loses its network and its model. The
run cannot be re-attached later either: the link is a framed byte stream with no resync point.
`ContainerRunService.stopAll` therefore stops every run on quit, and the next launch sweeps
what is left.

So, unlike a chat turn, a container run cannot be handed off at quit. Its host side has to
start out of the app.

### Decisions

1. **A run host process per run, started with the run.** `ContainerRunService.drive` keeps
   everything it does today up to the runner call: arming, provider choice, budgets, the
   checkout, the supervisor task and the decision-log entry. It then starts
   `dist/main/container-run-host.js` the same way the turn worker starts (the app binary under
   `ELECTRON_RUN_AS_NODE`, detached, logging to `<profile>/logs/`). That process calls
   `runThreadInContainer` and owns the stdio link until the run ends.
2. **The host process resolves the provider itself.** `hostInference` is a factory, and the
   key must not travel through argv, the environment or a file, so the app hands over only
   serialisable inputs: model id, `useAgentLogin`, workspace, prompt, carry-in ref, budgets,
   install choice, engine, runtime id and egress allowlist. The host boots the profile
   read-only with the keyring cipher (as the turn worker does) and calls
   `resolveContainerProvider` again. If the egress it gets differs from what the app armed, it
   refuses to run. A provider whose sign-in can rotate a refresh token on refresh (ChatGPT
   plan) would lose the new token in a read-only host, so such a run stays in the app as it
   does today and stops on quit. So does a run on a profile whose stored keys only
   `safeStorage` can open (no OS keyring, so they were never moved to the keyring cipher):
   the host could not open them. The rest of the app's environment still reaches the host,
   as it reached the engine CLI before, so a key that exists only there travels with it.
3. **Progress travels over the run's socket.** Like the turn worker's (`turn-worker-socket.ts`):
   the host streams phase and log lines and, at the end, the record, and takes `stop`.
   `<profile>/container-hosts/<runtime id>.json` names the host's pid and socket, so a
   relaunched app finds live runs without the supervisor. The host is started in its own
   process group; when the app loses it without a result (it died, or never listened), the
   app ends that group and cleans up what the runner would have: the container and the
   staged copy of the user's sign-in.
4. **Quit leaves host runs alone.** `stopAll` skips runs whose host process is alive. The
   supervisor task is moved out of the shutdown cancel. Today shutdown cancels every running
   external task with a process handle, which would force-remove the container. Instead the
   task records that the run continues outside the app, and the relaunched app settles it
   from the record.
5. **Relaunch reattaches from the host file.** At start-up, after the orphan sweep (which already
   skips running containers), the service lists run directories with a live host. It connects
   to each one, and puts its progress back in `runs`, so the banner, the dialog and Stop work
   as before. A host that died leaves `record.json`, or nothing; the run then settles as
   failed with what the record says.

### Slices

- **C1, run host process.** The entry, the bundle entry, the socket, and `drive` delegating to
  it. A run the app started finishes the same way, through the host. Exit gate: the container
  run e2e passes with the host in between.
  Status: built. `run-host.ts` is the host, `run-host-client.ts` the app's end,
  `run-host-entry.ts` the bundle entry (`dist/main/container-run-host.js`), and the local
  line is shared with the turn worker (`local-socket.ts`). The bundled host boots on a
  fresh profile, resolves its provider and refuses changed egress; the container e2e
  through it is still to run. Until C2, the host treats an app that leaves before the run
  ends (its line closes), or one that never attaches within the app's 30 s connect
  deadline, as a stop: nothing could see or stop the run otherwise, and decision A8 of
  `thread-in-container.md` (an orphaned run winds itself down) keeps holding for the app.
- **C2, survive quit.** `stopAll` and supervisor shutdown leave host runs alone, and
  relaunch reattaches from the host file. C2 drops C1's stop-when-the-app-leaves rule.
  Exit gate: quit mid-run, relaunch, and see the run
  finish once with its commits on the ref.
  Status: built. `stopAll` lets go of host runs when `continueTurnsAfterQuit` is on (the
  client's `detach`), and every other run stops as before. The supervisor's external-task
  lifetime hooks keep the run's task running through shutdown (`survivesShutdown`) and
  through the restart reconcile while its host is alive (`isAlive`). After the supervisor
  loads, `reattach` follows each live `container-hosts/<runtime>.json` and settles the
  run and its task as if this session had started it.
  A host that ends with no app attached keeps its file and writes how the run ended into it
  (`ended`), so a relaunch after the run finished settles the run and its task from that,
  and the settled listeners record it in the thread. A host that was killed without saying
  (`lost`: its pid is gone and there is no `ended`) settles as failed, and the app removes
  its container and staged sign-in. The host stops its run on SIGTERM, SIGHUP and SIGINT,
  so a logout or shutdown runs the runner's own cleanup. The app removes a host file once
  it has settled the run, and also when following it fails, so a file whose pid now
  belongs to another process is tried once. Quits nobody chose (signals, faults) and quits
  that install an update stop container runs instead of letting them go, as for turns, and
  so does a run the user already asked to stop. The close dialog names container runs
  alongside working threads.
- **C3, settle without the app.** When no app is attached at the end, the host records the
  run in the thread's model history itself (`recordContainerRunTurn`, which the app runs from
  `onSettled` today). Without this step, the next message to the thread does not know what
  the run did until the app has seen it settle.

## Risks

- **Two writers on shared stores.** Covered by decision 4. A worker that writes
  `config.json` would silently drop desktop changes, so the entry installs a store backend
  that reads the profile once and keeps writes in memory, logging each key it could not
  keep. A test pins that the file is never written.
- **Lease gaps on store writes.** O1 still lacks epoch checks at write sites. A worker that
  loses its lease (for example to a desktop forced to take over after expiry) can finish one
  in-flight write. Acceptable for W1–W3, because the desktop never takes over a live worker's
  lease; it waits.
- **Orphaned workers.** A worker whose turn hangs holds its lease while it heartbeats. The
  turn's own step and time limits bound it, and W4 gives the user a stop.
- **Platform launch.** macOS: the child of an app that quits survives if it is detached and
  in its own process group. Linux: same, with `setsid` semantics from `detached: true`.
  Windows is low priority and not covered by W2's exit gate.
- **The `RunAsNode` fuse.** The worker runs the app binary with `ELECTRON_RUN_AS_NODE=1`.
  A packaged build that flips that fuse off (computer use asks for it) breaks the worker and
  the other Node workers that launch the same way. Such a build needs a separate Node
  binary or a utility process kept alive past quit instead.
- **Following without the socket lags the stream.** When the worker cannot be reached, a
  followed thread repaints from disk and shows finished messages, not tokens as they stream.
- **OAuth refreshes the worker cannot save.** A sign-in that refreshes by rotating its
  refresh token would leave the app holding a spent token, because the worker keeps store
  writes in memory. ChatGPT plan models refresh this way, so the worker leaves those turns
  for the next launch. MCP servers that sign in with OAuth have the same gap; a refresh in
  the worker is lost and the app signs in again on next use.
