# A desktop shell as a client of the worker

**Experimental implementation.** Phase R11 of the
[worker roadmap](harness-worker-roadmap.md) includes a client-only main process, host-owned
background tasks, the profile lock, native operations and a
[driven shell](https://github.com/copse-dev/agent-pane/pull/4691). The
[kill, relaunch and reattach gate](https://github.com/copse-dev/agent-pane/pull/4692)
covers the client lifecycle. Protected prompt review still has its own requirements below.
The [Servo migration](tauri-servo-migration.md) remains a separate decision.

## The goal

A desktop shell that attaches to the profile's resident turn host, and through the same code
the app uses today to the workers on SSH hosts and Copse machines. It shows threads, sends
prompts, answers decisions and stops turns. It never runs the agent loop, never holds a
thread's writer lease, and never owns a turn. Quitting it, or killing it, is a detach: every
turn it started goes on in the host, and the next launch follows it.

Tauri is the first shell, because the pieces already exist in the repository and beside it:

- The Rust shell lives in [copse-dev/tauri-shell](https://github.com/copse-dev/tauri-shell),
  built in that public repository and consumed here as a pinned, checksummed binary
  (`scripts/tauri-shell.mts`, `scripts/tauri-shell-checksums.json`). Nothing here compiles
  Rust.
- `src/sidecar/` runs `src/main` as plain Node with `electron` aliased to a shim
  (`src/sidecar/electron-shim/index.ts`). The renderer reaches it over a loopback WebSocket
  with a per-launch token (`src/sidecar/ws-server.ts`, `src/shared/tauri/ws-protocol.ts`),
  and the inbound channels are the API manifest plus a short reviewed list
  (`scripts/lib/shell-channels.mts`, R9 step 3).
- The shell and the sidecar already speak a stdio line protocol (`src/sidecar/shell-link.ts`:
  `create-window`, `window`, `window-event`).

The other candidates were weaker fits. A browser tab (R9) is already a client of the worker,
but it has no native surface, so it can never satisfy a native confirmation and stays limited
to the shared chat. A new shell in Swift or GTK would rebuild the window, bridge and
allowlist work the Tauri prototype has done, for one platform at a time. The Electron app in
the same client-only mode is a by-product of this plan (step 1), not an alternative to it.

The Tauri shell draws with Tauri's system webview, not the patched Servo runtime the
prototype uses (decision 1 below). Servo stays its own track.

## What the shell is

The prototype runs all of main under the shim, so today it is not a client: it runs turns in
its sidecar whenever the host is off (the default, `turnsRunInHost` is still Experimental) or
cannot take a turn. R11 keeps the sidecar but puts main in a client-only mode, and moves into
the host the one thing a client cannot keep (background tasks).

```text
 Tauri shell (Rust, pinned binary)        Client sidecar (Node, dies with the shell)
 ─────────────────────────────────        ──────────────────────────────────────────
  windows, menus, native dialogs  ◄─stdio─►  src/main in client-only mode
  notifications, deep links                   · settings and profile stores (the "app"
  single instance                               of local-turn-worker.md decision 5)
        │                                     · file tree, diffs, git reads, terminals
        │ loads                               · SSH and Copse machine links, as today
        ▼                                     · no dispatcher run, no lease, no hand-off
  webview: the renderer, unchanged ◄──WS──►        │
  (window.api over the loopback                    │ turn host protocol (Unix socket)
   socket, per-launch token)                       ▼
                                          Resident turn host (one per profile)
                                           · every turn, its lease, its approvals
                                           · background tasks (step 2)
                                           · schedules and the phone while no client is open
```

The considered alternative was to move all of main's handler table into the host and leave
the shell as Rust plus a webview (`client-server-split.md` step 4, the daemon). It is not
R11's shape, for three reasons. The host would serve some 240 channels, keys and settings
among them, to anything on its socket, which widens the process that runs unattended. Most of
those channels (file tree, diff viewer, terminals) are per-window work that ends with the
window in Electron too. And step 4 is the repository split, which is the user's call. The
client sidecar can still shed channels into the host one at a time later.

## What main does today, and where each piece goes

From the 90 non-test files under `src/main` that import `electron`, and the shim's stubs.

| Concern                                                                                                                                                   | Electron today                                                         | The prototype today                                                                                              | R11                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Turns, the agent loop, leases, approvals while nobody watches                                                                                             | Host when `turnsRunInHost` is on, else main                            | Same, in the sidecar                                                                                             | **Host only.** The sidecar never runs one (step 1).                                                                                                                                   |
| Background tasks (`run_shell` with `yield_after_ms`, `run_background`)                                                                                    | The app's task supervisor; a host turn asks the app over `task-call`   | Same, in the sidecar                                                                                             | **Moves into the host** (step 2). A client's supervisor would die with the window.                                                                                                    |
| Schedules, the phone companion                                                                                                                            | Main while open; the host after a quit with the switches on (R6, R7)   | Same                                                                                                             | Unchanged, but the host's "is an app open" check reads Electron's `SingletonLock`, which the sidecar never writes (step 3).                                                           |
| SSH and Copse machine workers, the inference relay                                                                                                        | Main's ControlMaster forwards (R3, R8)                                 | Same                                                                                                             | **Stays in the sidecar**, as the app does it. When the shell goes, SSH turns pause as they do after an Electron quit, unless the host's switch lends keys.                            |
| Settings, projects, `ssh-credentials` stores                                                                                                              | Main writes; the host proposes writes (`host-store-write-policy.ts`)   | Same, and nothing stops the Electron app writing the same profile at once                                        | **Stays in the sidecar**, with one desktop client per profile (step 3).                                                                                                               |
| API keys                                                                                                                                                  | Keyring cipher (`@napi-rs/keyring`), still reading `safeStorage` blobs | `safeStorage` throws; the keyring cipher works                                                                   | **No shell piece.** The host and the sidecar open keys through the keyring cipher. A blob never migrated off `safeStorage` cannot be read; the shell says to open the Copse app once. |
| Native confirmations: `confirmNativeAction`, `confirmNativeApproval`, "Send my keys", "Keep running", "Keep connected", Copse machine teardown and egress | `dialog.showMessageBox` from main                                      | **Resolves `{ response: 0 }`**, which is Deny in `confirmNativeAction` but the approve button in the other three | **Shell native**, requested by the sidecar only, answered by the OS dialog only. See "Native confirmations stay native".                                                              |
| Protected prompt review (`windows/protected-prompt-review.ts`)                                                                                            | An isolated `BrowserWindow` partition                                  | Its channels are closed, so it cannot open                                                                       | **Out of scope.** What needs it is refused in the shell, as now.                                                                                                                      |
| File and folder pickers, save dialogs                                                                                                                     | `dialog.showOpenDialog` / `showSaveDialog` from main                   | Always cancelled                                                                                                 | **Shell native.** The path goes to the sidecar, never to the page, as today.                                                                                                          |
| Window chrome, window ops, close-confirm                                                                                                                  | `BrowserWindow`                                                        | `create-window`, `window`, `window-event`; the OS window closes before main can confirm                          | **Shell native.** The shell defers a close until the sidecar answers.                                                                                                                 |
| App menu, `menu:*` events                                                                                                                                 | `Menu`                                                                 | No-op                                                                                                            | **Shell native**: the sidecar sends the menu, the shell sends clicks back.                                                                                                            |
| Notifications, dock badge                                                                                                                                 | `Notification`, `app.dock`                                             | No-op                                                                                                            | **Shell native**, with clicks sent back.                                                                                                                                              |
| Single instance, `copse://` deep links, second launch                                                                                                     | `requestSingleInstanceLock`, `open-url`, `second-instance`             | The lock always succeeds                                                                                         | **Shell native**, holding the profile lock that Electron and the host read (step 3).                                                                                                  |
| Theme                                                                                                                                                     | `nativeTheme`                                                          | Stub                                                                                                             | **Shell native**: the shell sends the OS theme and its changes.                                                                                                                       |
| Open a link, show in folder, trash                                                                                                                        | `shell.*`                                                              | `open` / `xdg-open` from the sidecar; trash does nothing                                                         | Open and show **stay in the sidecar**; trash becomes **shell native**.                                                                                                                |
| Terminals (`terminal-service.ts`, node-pty)                                                                                                               | Main; they end with the app                                            | Same                                                                                                             | **Stays in the sidecar** and ends with the shell, as in Electron. Agent commands already run in the host.                                                                             |
| Git reads for the diff panel, branches, PRs                                                                                                               | Main (`git-service.ts`, `gh-handlers.ts`)                              | Same                                                                                                             | **Stays in the sidecar.** Git a turn does runs in the host already.                                                                                                                   |
| MCP servers and plugins                                                                                                                                   | Settings in main; the host boots MCP for its turns                     | Same                                                                                                             | MCP for turns stays in the host, editing in the sidecar. A plugin with its own runtime makes the host refuse the turn (`pluginRuntimes`); the shell says why (decision 3).            |
| ChatGPT-plan models, remote agents                                                                                                                        | Main, since the host says it cannot run them                           | Same                                                                                                             | **Refused in the shell** until the host can run them (decision 3).                                                                                                                    |
| The agent's browser tool, the browser pane, canvas previews                                                                                               | Electron web contents (`services/browser/session-manager.ts`)          | Not available                                                                                                    | **Out of scope**: they need Chromium. The pane is hidden in the shell. The host's hello does not yet say whether it has the browser tool; step 1 adds that.                           |
| Updater                                                                                                                                                   | `electron-updater` (macOS)                                             | Stub                                                                                                             | **Out of scope** while the shell is a developer build (decision 4). A host of another version retires as today (`local-turn-worker.md` decision 6).                                   |
| Global shortcuts                                                                                                                                          | `globalShortcut`                                                       | No-op                                                                                                            | **Out of scope.**                                                                                                                                                                     |

## Native confirmations stay native

Several settings and approvals are deliberately not something the renderer can grant: turning
on "Keep running while this computer is closed" sends API keys to an SSH host
(`ssh-workspace-ipc.ts`, "Send my keys"), the two while-closed switches let things run with
nobody at the computer (`settings-handlers.ts`), and every remembered approval and Copse
machine action goes through `confirmNativeAction`. Under Electron, main shows the dialog and
only the OS answers it. In the shell the same must hold, and the page must not be able to
satisfy a confirmation alone:

1. **Only the sidecar asks.** A `confirm` request goes from the sidecar to the shell on the
   shell's stdio, with title, text and buttons from main-side state, as `dialog.showMessageBox`
   takes them now. A page can start the flow that leads to a confirmation (a settings
   toggle), never the confirmation itself.
2. **Only the OS dialog answers.** The shell sends the button the user pressed back on the
   sidecar's stdin. Nothing that arrives on the WebSocket can settle a `confirm`, and the
   webview is granted no Tauri commands at all: its capability file lists no dialog, shell,
   filesystem or notification permission, so page scripts cannot open a native dialog either.
3. **Anything else is a cancel.** No shell attached, a shell too old to know `confirm`, a
   window that is not visible, a dialog error or a shell that exits mid-dialog all resolve to
   the dialog's `cancelId`. Today the shim answers every message box with `response: 0`,
   which for "Send my keys", "Keep running" and "Keep connected" is the approve button. The
   prototype is a developer build, but this is fixed first (step 1), before anything else.
4. **Test answers stay out of real builds.** `build-tauri.mts` compiles the sidecar with
   `__COPSE_TEST_SCENARIOS__` on, which lets `COPSE_E2E=1` approve every native confirmation
   (`native-human-confirmation.ts`). A shell build that is not an e2e build compiles it out,
   as a release Electron build does.

## The protocol surface

R11 adds no new listening surface (the roadmap's third rule). It reuses three lines and widens
one.

**Renderer to sidecar: the API protocol, unchanged.** The webview speaks the published API
protocol (`schemas/api-protocol.manifest.json`, `API_PROTOCOL_VERSION` in the `hello`) over the
loopback WebSocket, limited to `shellChannelsFrom`'s list. A channel for something the shell
does not offer answers with a typed "not available in this window" error rather than a silent
no-op.

**Sidecar to host: the turn host protocol.** The `turns` role of
`schemas/worker-protocol.manifest.json` (protocol 5) already carries what a client needs:
`hello`, `dispatch`, `status`, `attach` and `attached`, `stop`, `approval` and its answer,
`review-diff`, `ssh-prompt`, `ask-user`, `thread-prompt`, `task-call`, `store-write` and
`store-write-saved`, `profile-changed`, the `infer` relay, and `chunk` and `snapshot` for
following. The gaps:

- **G1, background tasks.** The host asks the attached app's supervisor (`task-call`); with
  the supervisor in the host (step 2), the direction turns round: the host tells clients what
  its tasks are doing (`task-changed`), and Cancel from the window reaches the host.
- **G2, an open client.** The host decides whether an app is open by reading Electron's
  `<profile>/SingletonLock` (`host-schedules.ts`). The shell must hold the same lock (step 3).
- **G3, versions.** The shim reports `npm_package_version` or `0.0.0-sidecar` as the app's
  version, so the sidecar and an Electron app of the same commit would each retire the
  other's host. The sidecar reports the build's version (step 3).
- **G4, starting the host without Electron.** `startTurnHost` runs `process.execPath` with
  `ELECTRON_RUN_AS_NODE`. Under the shell that is the bundled Node, which needs a host bundle
  whose native modules match it, as `dist/main/ssh-worker.cjs` already is for SSH hosts (step 3).
- **G5, what the host can run.** The hello lists models, plugin runtimes and the sandbox, not
  the agent's browser tool. A client that never falls back needs to know before it sends
  (step 1).

**Sidecar to shell: the stdio line, widened.** `shell-link.ts` gains a `hello` with a version
both ends check, then these messages. A message the other end does not know is answered as a
cancel or ignored, never guessed at.

| Direction       | Message                                              | Purpose                                                                                  |
| --------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| sidecar → shell | `confirm` (id, window, title, text, buttons, cancel) | Native message box. Answered only by `confirm-answer`.                                   |
| sidecar → shell | `open-dialog`, `save-dialog`                         | File and folder pickers; the answer is a path or a cancel.                               |
| sidecar → shell | `notify`                                             | A notification; a click comes back as `notification-click`, else `notification-closed`.  |
| sidecar → shell | `menu`                                               | The app menu as ids, labels and OS roles; clicks come back as `menu-click`.              |
| sidecar → shell | `trash`                                              | Move a path to the OS trash.                                                             |
| sidecar → shell | `close-answer`                                       | Answers a `close-requested` window event; the shell holds the OS close until it arrives. |
| shell → sidecar | `theme`                                              | The OS theme at start and on change.                                                     |
| shell → sidecar | `open-url`, `second-launch`                          | A `copse://` link or a second launch, from the single-instance plugin.                   |

Because the binary is pinned, each change to this line is a tauri-shell release and a
`SHELL_RELEASE` bump in the same pull request, as `docs/servo-mode.md` already requires.

## Decisions

1. **The shell's Node side is main in client-only mode, not a new process.** It reuses
   everything R1 to R9 built for the app's side of the line (the follower, the inference
   relay, the store-write policy, the SSH and machine links), and the same mode can be tested
   under Electron with the existing e2e suite.
2. **Client-only means no fallback.** A turn the host refuses, or cannot be asked about, is
   never run in the client. The thread shows why: "This chat can't run from this window yet.
   Open it in the Copse app to continue." The in-app continuation of interrupted turns and
   the quit hand-off (W2) are off: the host owns both.
3. **Quitting the shell always detaches.** `continueTurnsAfterQuit` does not apply to it;
   stopping a turn is Stop on its thread, or "Stop all and quit" in the menu.
4. **One desktop client per profile.** The shell and the Electron app take the same profile
   lock, so two clients never write the same stores at once. The phone and the browser tab
   stay what they are: clients that never write the stores themselves.
5. **The shell reaches SSH and Copse machine workers as the app does**, through its sidecar's
   ControlMaster forwards, not through the local host. Routing them through the host would
   let SSH turns keep their relayed model calls after the shell quits, but it moves the
   inference relay and SSH prompts into the unattended process; that is later work if wanted.

## Steps

Each step ships on its own. Steps 1 to 3 change main and the host and are tested under
Electron; steps 4 to 6 need the shell.

### 1. Client-only main

- The shim's message box resolves to `cancelId`, and to a refusal when none is given; a unit
  test pins it for the three dialogs whose approve button is 0.
- A `clientOnly` mode of main, on in the sidecar build and settable for e2e under Electron:
  the host starts at launch whatever `turnsRunInHost` says; the turn host link's `app`
  placement (`turn-host-link.ts`) never runs a turn in main; a turn the host refuses fails with decision 2's message; the dispatcher's
  in-process run throws in this mode; the interrupted-turn continuation and the quit
  hand-off are off; quit detaches.
- The host's hello says whether it has the agent's browser tool (G5), and `turnNeeds` reads
  whether browser tools are on, so the window knows before it sends.
- Window-facing text for the refusals names the model or the missing piece in plain words,
  and uses neither "harness" nor "capability".

_Exit gate:_ unit tests show the router in client-only mode never runs a turn in main, for a
refusal, a lost answer, a dead host and a host of another version. An e2e under Electron
(`tests/e2e/client-only-main.e2e.ts`) runs a turn in the host, shows the refusal for a
ChatGPT-plan model, quits mid-turn with no dialog, relaunches, and finds the turn finished
once.

_As built:_ `src/main/client-only.ts` holds the mode. The sidecar turns it on before main
loads; an e2e build turns it on with `COPSE_CLIENT_ONLY=1`.

- **Refusals.** A refusal is `TurnRefusedInWindow`, shown the way the window shows an SSH host's
  refusal: the thread goes idle and the reason appears as a toast. A turn whose line dropped, or
  whose host died before it claimed the turn, says to send it again. A host that refuses because
  another turn holds the thread says so with the `thread-busy` code on `refused` (older hosts
  send none), and the window queues the prompt as it does for a busy thread.
- **Host start.** A turn sent while the launch is still starting the host waits for that start
  (`startingHost`) before it can be refused. A host that stopped later is started again by the
  next turn (`restartHostWith`), which waits for it the same way.
- **The sent bubble.** A turn refused after main claimed its bubble's one-use receipt gives the
  receipt back (`optimisticReceipt`), so sending the queued bubble again reuses it rather than
  adding a second copy.
- **Continuation.** Interrupted turns are continued only on an SSH project's host. One that would
  continue in this process is left to the user.
- **The agent's browser.** The browser check applies only in client-only mode: with the switch
  on, the Electron app keeps sending such turns to the host as before. The browser tool is on by
  default, so a client-only window refuses every turn until it is turned off. The e2e's refusal
  is that one; the unit tests cover the ChatGPT-plan refusal.
- **Quitting.** Client-only main skips the close question only while no SSH host's turn and no
  container run is going. Host turns always detach. The question names only the SSH turns the
  quit stops, says the other threads go on, and says container runs are kept when the "When
  Copse closes" setting keeps them, as it does.
- **Too big for this step, so refused up front with their own words.** These keep their claims
  in this process today:
  - Phone prompts, refused before their grant is spent.
  - Delegated subthread prompts, refused before their grant is spent.
  - A host turn's request to prompt another thread, answered as refused before anything is
    queued.
  - Scheduled runs. Main's schedule and branch-CI schedulers do not start, and none fire while
    a client-only window is open, because the host fires schedules only while no app is open
    (`host-schedules.ts`). Run now is refused too, before its run is recorded. Schedules
    running in the host beside an open client is later work.

### 2. Background tasks in the host

The task supervisor moves into the host: a host turn's background command gets its durable
handle, its completion wake and its record there, and the client's Background tasks control
reads and cancels through the line (G1). The app's startup reconciliation leaves tasks a live
host owns alone. This is the last item `local-turn-worker.md` H6 lists against turning the
host on by default, so it helps the Electron app as much as the shell.

_Exit gate:_ unit tests for the host supervisor's adopt, settle and cancel, and for
reconciliation with a live host. `foreground-shell-yield` passes with the host on, and a new
e2e starts a background command from a host turn, kills the app, relaunches, and sees the
command's completion wake the thread once.

_As built:_

- **The host's own supervisor.** The host's process-wide task supervisor
  (`useTurnHostTaskStore`) keeps its records in `host-tasks/` beside each project's `tasks/`,
  so neither the app's supervisor nor the host's loads, settles or compacts the other's. A host
  turn's background command, its native workers and their completion wakes are recorded and
  settled there (`host-tasks.ts`). A command that ends while no app is attached settles at
  once, and the host starts its thread's wake; the wake's own approval, if it needs one,
  waits for the next app. A retiring host that fails its tasks past its limit wakes nobody
  for the commands it then stops.
- **Clients read and cancel through the line.** On attach the host sends the tasks it holds
  that have not finished, and those that failed (`tasks`, before `attached`, read and sent in
  one step), then each change (`task`). A host that could not load its tasks sends an empty
  `tasks`: each command's task loads them first, so it runs none. A failed task stays in the
  Background tasks control until the store compacts it, as the app's own do, even when it
  failed while no app was attached. The app keeps a copy (`host-task-mirror.ts`) that the
  control lists beside the app's own tasks, and drops it when the line drops. Cancel and
  Resume on a host task go back as `task-op`, to any host on the line that sent its tasks,
  including one of an earlier version retiring while its commands run. A quit that keeps no
  turns (`stop-all`) cancels the host's running tasks too, as the app's own quit cancels its
  own.
- **Stopping a thread's host commands.** Deleting or archiving a thread cancels its host
  commands and waits for the host's answers. The host answers a cancel once the command has
  exited, waiting out the kill grace as the app's own stop does, and answers no task when it
  still runs after that: the stop forgets the command as it signals it, and the supervisor
  records a cancel before stopping the command and only logs a stop that throws. The delete
  or archive fails, to be retried, unless every answer is a task that ended. A command that
  was running when the line dropped is kept aside with the pid of the host that ran it, and
  keeps its thread busy, so archiving asks first. Stopping it reaches the host again
  (connecting, never starting one); the tasks a host sends settle what was kept aside. The
  commands are dropped once that host's process is gone, or once nothing listens on the
  host's socket (a live host always holds it), as they went with it (a new host fails their
  tasks when it starts).
- **Startup reconciliation.** The app's store no longer gets host tasks, so its startup
  reconciliation has none to leave alone. A new host fails the running tasks a host before it
  left, since their commands went with it. The app still answers the task calls of a host of
  an earlier version (`host-task-records.ts`), as one retiring after an update hands its
  commands over, and still asks a live host about the tasks it recorded for one. The other
  way does not hold: after a downgrade, an older app cannot see or cancel the tasks a newer
  host records, since it does not know the `tasks` and `task` messages and drops them. Those
  commands still settle and wake in the host.
- **Native workers.** A host turn's read-only and isolated workers are recorded by the host's
  supervisor too, so their rows show in the window and cancelling one reaches the host
  (`local-turn-worker.md` H6, "Native worker tasks").
- **SSH hosts and schedules.** An SSH host's worker still refuses to leave a command in the
  background. A scheduled run the host fires while no app is attached is still refused one
  when it adopts it, as before; with an app attached it may leave one running.
- **e2e.** `foreground-shell-yield` runs its cases in the app and again with the host on, and
  `turn-host-background-wake` kills the app while a host turn's background command runs and
  finishes the command with no app. It checks that the host's store records the task
  completed and that the host starts the wake before the relaunch, then that the relaunched
  app shows one wake and one reply, with the command started once.

### 3. One client per profile, and a host without Electron

- The sidecar takes the profile's `SingletonLock` in the form Electron writes, so the
  Electron app, the shell and `host-schedules.ts` agree whether a client is open (G2). A
  second launch of either gets "Copse is already open" and focuses the first where it can.
- Windows has no `SingletonLock` file, so this lock does not exist there. Until a shared
  lock both clients take on Windows (a named mutex) is built and tested, the shell refuses
  to start on Windows. Windows is out of scope for R11.
- The sidecar reports the build's version (G3), so either client attaches to a host the
  other started.
- The host bundle for the shell is built self-contained for plain Node, as
  `ssh-worker.cjs` is, and the sidecar starts it on the shell's Node (G4). The sidecar's own
  native modules (node-pty, the sandbox runtime) are built for that Node too.

_Exit gate:_ unit tests for the lock's format and staleness. An integration test starts the
headless sidecar (no Rust, `TAURI_SHELL` unset), which starts the host on plain Node and runs
a mock turn there; then an Electron e2e on the same profile attaches to that host, follows
the thread, and is refused a second client while the sidecar holds the lock.

_As built:_

- **The lock.** `src/main/profile-lock.ts` reads the lock in Electron's POSIX form: a
  `SingletonLock` symlink to `<hostname>-<pid>`, the pid after the last dash. A profile is
  free with no link, held by a live process of this machine, stale when that process is gone
  or the link names nobody, and another machine's when it names another host, which this one
  cannot check and the sidecar does not take. `host-schedules.ts` asks it whether an app is
  open (a live holder of this machine), so a host leaves schedules to the shell as it does to
  the Electron app.
- **The sidecar takes it** (`src/sidecar/single-instance.ts`), through the shim's
  `requestSingleInstanceLock`, so main's own single-instance code runs unchanged. It listens
  on Chromium's second-launch socket first, then writes the lock and reads it back, then
  points `SingletonSocket` at its socket, in a private temporary directory that holds
  `SingletonCookie`, the same cookie the profile links to. A second Electron launch connects
  there and sends `START`, its directory and its arguments, then closes its side; the
  sidecar reads to that end, answers `ACK` and raises `second-instance` in main, which
  brings its window back (the shell's to do) and takes any thread link. A message too long
  to be a launch is answered `ACK` and dropped, since a launch that hears nothing may kill
  the holder for hung. A second sidecar does what a second Electron launch does: it sends
  its launch to the holder and quits, printing "Copse is already open on this profile.", or
  exits non-zero when the holder does not answer.
- **Taking a lock over.** The sidecar takes over, once, a lock whose holder of this machine
  is gone, and one that names a live process of this machine whose socket refuses the
  connection or is not there: a pid a crash left and an unrelated process now has. That
  check connects from a short child process, since the lock is taken synchronously, and
  only an explicit refusal or a missing socket counts: a check that fails or times out, a
  live holder whose socket links are still missing after a quarter of a second (one that
  has just written its lock), or a socket that answers without the profile's cookie, all
  count as held. Each decision and the removal it leads to come from one read of the lock;
  a takeover removes only the lock it read, and the socket and cookie links only if they
  still lead where they did, so two launches that find the same stale lock never remove
  each other's. A lock from another machine is never taken: the sidecar says whose it is
  and exits non-zero before main says anything. The windowed shell must show that message
  itself (step 5), since a sidecar's stderr is not a window. On exit the sidecar removes
  only the links that are still its own. One case is taken over that should not be: a live
  Electron app whose socket directory a temp cleaner has removed refuses nothing, so the
  sidecar finds the socket missing and takes the profile, and the two then share it until
  one quits. Telling that app from a reused pid needs the holder's executable, which
  Chromium checks and the sidecar does not yet.
- **Keeping the socket.** Serving the socket is required, not a courtesy: an Electron launch
  that cannot reach it checks whether the lock's pid is a Chrome process, finds the
  sidecar's Node, and takes the profile as orphaned, running as a second client. So the
  sidecar listens before it writes the lock, and fails to take the lock if its socket is
  not there. Every ten seconds it checks that its socket and the profile's links are still
  there, and listens again or relinks when a temp cleaner has removed them; a check that
  fails is logged and tried again at the next. A lock that has gone is written again; a
  lock that cannot be read just now is left for the next check. A check that finds the
  lock is another client's now (it relinked just as the lock changed hands, or another
  launch took the lock over) lets the profile go and quits the sidecar through main's
  SIGTERM handler, the quit nobody is there to answer, so no "still running" prompt keeps
  it open; if that quit has not finished in fifteen seconds, it exits. Two
  gaps remain: the moment at startup between the lock and the socket link (milliseconds),
  and up to ten seconds after a cleaner removes the socket. A launch in either is not
  refused.
- **Windows.** The sidecar refuses to start there (`supported-platform.ts`) and says to open
  the Copse app instead.
- **Version.** The sidecar reports the version of the tree it was built from
  (`__COPSE_SIDECAR_VERSION__`), and an unpackaged Electron app now launches and greets the
  host with Copse's version, not Electron's, so the two attach to each other's host rather
  than retiring it.
- **The host on plain Node.** `build:servo` bundles `dist/sidecar/turn-host.js` from the host
  entry with only the native and optional modules external
  (`SIDECAR_TURN_HOST_BUNDLE`), checks the bundle's imports from esbuild's metafile against
  that list, and loads node-pty and the keyring under plain Node. Both are Node-API modules,
  so the copies Electron uses load in Node unchanged; the sandbox runtime is JavaScript. The
  sidecar starts the host with its own Node, the shell's.
- **The gate.** `tests/e2e/sidecar-client-lock.e2e.ts` seeds a profile with the Electron app,
  quits it, starts the headless sidecar and sends a scripted turn over its WebSocket as the
  webview would. The host runs it on plain Node from the sidecar's bundle and holds it. An
  Electron launch on the profile is refused and hands its launch to the sidecar; the sidecar
  quits, and the Electron app attaches to the same host, which neither retires nor is
  replaced, and shows the turn finish once. It needs a servo build, so it runs in the
  servo-mode workflow's `client-lock` job rather than the main shards, and skips on Windows.
  Protected prompt review is off in it: its window is the shell's to open (step 4).

### 4. Native pieces in the shell

- The `ShellHost` interface (`client-server-split.md` step 2): window, dialogs, confirm,
  notification, menu, theme, trash, deep links. Electron implements it; the shim's stubs are
  replaced by a shell-link implementation.
- The shell-link `hello` and the messages in the table above, in a tauri-shell release, with
  the webview's Tauri capability file empty and the single-instance and deep-link plugins on.
- A shell build that is not an e2e build compiles out `__COPSE_TEST_SCENARIOS__`.

_Exit gate:_ unit tests for the line's codec and version check, and for each native call
failing closed with no shell, an old shell, or a shell that exits mid-call. A test in
tauri-shell asserts the frontend's capability set is empty. An integration test runs the
headless sidecar against a scripted stand-in for the shell on stdio and a WebSocket client in
the renderer's place: turning on "Keep running schedules after Copse closes" is declined when
the stand-in answers Cancel or closes its stdio, saved when it answers the approve button,
and never settled by any frame the WebSocket client sends.

_As built:_ the sidecar's half. The shell's half is a tauri-shell change that is not yet
released, and until it is, the sidecar treats the pinned shell as one that never says hello.

- **The line, protocol 2.** `src/sidecar/shell-link.ts` sends `hello` with
  `SHELL_PROTOCOL_VERSION` (`shell-protocol-version.mts`) when it starts. It parses each line
  from the shell with zod, and passes a message it does not know to nobody. On the shell's
  side, a line it does not know that carries an `id` is answered with `error`.
  `src/sidecar/shell-calls.ts` keeps the requests that are waiting for an answer. Every way
  a request can end other than the answer it asked for settles it as a cancel (`null`):
  - no shell;
  - no `hello` within five seconds;
  - a `hello` of another version;
  - an answer of the wrong kind, or for no request that is waiting;
  - the shell closing its stdio while the request waits;
  - an `error` for the request.

  After any of these but the last, later requests are cancelled without being sent; a
  wrong answer is logged as the shell breaking the protocol. An `error` is an ordinary
  failure of that one request, such as a dialog that could not open, and the link stays
  ready. There is one more exception: a shell that missed the deadline and then says
  hello in this version is ready from then on, while the requests it missed stay
  cancelled.

- **ShellHost lives in the shim, and main is unchanged.** The plan put `ShellHost` behind
  both Electron and the shell (`client-server-split.md` step 2). As built, it is only the
  sidecar's interface: `src/sidecar/shell-host.ts`, with `confirm`, `openDialog`,
  `saveDialog`, `notify`, `setMenu`, `trash` and `answerClose`, plus the routing for
  `theme`, `open-url`, `second-launch`, `menu-click`, `notification-click` and
  `notification-closed` (it keeps the newest 64 notifications' handlers). The shim's
  `dialog`, `Menu`, `Notification`, `shell.trashItem`, `nativeTheme`, `open-url`,
  `second-instance` and window close are built on it. Main still calls Electron's API, and
  under the sidecar that API is the shim, so main needs no second path. An Electron
  implementation of `ShellHost` would be code nothing calls until main is refactored to
  call the interface, and that refactor is still `client-server-split.md` step 2.
- **Message boxes fail closed** (`electron-shim/message-box.ts`). A message box is answered
  with the button the shell reports, if that button exists. Otherwise it is answered with
  its `cancelId`: with no shell, a hidden or missing window, an aborted signal, or any of
  the cancels above. A box without a `cancelId` is rejected, never guessed. A box raised
  before the shell's hello waits for the hello, up to its deadline, rather than declining.
  Its window is then checked as the dialog is sent, not as it was asked for, and an abort
  during the wait cancels it at once.
- **Other calls with no shell.** File dialogs report canceled, and `trashItem` rejects.
  Notifications report unsupported, and a menu is not shown.
- **Window close.** When the shell reports `close-requested`, the window's close chain runs
  and `close-answer` tells the shell whether main let it close. A shell that speaks
  protocol 2 holds the OS close until that answer arrives. A close listener that throws
  is logged. The shell still gets an answer, which says the window stays open unless it
  was already destroyed.
- **Test scenarios.** `build-tauri.mts` builds with `__COPSE_TEST_SCENARIOS__` off unless
  `COPSE_SHELL_E2E=1`, and minifies syntax so the dead branches go. It then fails if the
  sidecar or the renderer bridge still contains a scenario marker
  (`scripts/lib/test-scenario-markers.mts`, shared with `build.mts`). One marker is the
  log line of `confirmNativeAction`'s branch that lets `COPSE_E2E=1` approve every native
  confirmation, so that branch's absence is checked by name. The worker bundles
  keep the mock provider's code, as an Electron release build's do, because nothing in a
  release build turns it on. The servo-mode `client-lock` job builds with
  `COPSE_SHELL_E2E=1`, since its gate drives a scripted turn.
- **The integration test** is `scripts/smoke-shell-confirm.mts`
  (`npm run smoke:shell-confirm`), in the servo-mode `build` job after the sidecar smoke
  test. It plays the shell on the sidecar's stdio and the renderer on its WebSocket, and
  turns "Keep running schedules after Copse closes" on. Four frames are refused, the
  setting is not written, and the dialog stays open:
  - the shell's answer sent as a bare frame;
  - the same answer as a shell line;
  - an invoke on a confirm channel;
  - a send on a confirm channel.

  Writing the setting directly is refused too, and a well-formed `close-confirm:respond` on
  a live channel settles nothing. Cancel declines the change, and the approve button saves
  it. Turning the setting off asks nothing.

  The sidecar runs with `COPSE_E2E=1`. Saving a model provider (`confirmNativeAction`)
  still asks the stand-in: Deny refuses the provider and Save provider saves it. Run
  against an e2e build, the test fails at that step, because the provider is approved
  without asking.

  Closing stdio while the dialog is open declines it, and with the shell gone, later
  dialogs decline without being sent.

- **In tauri-shell** (`claude/project-thread-8kc90l-shell-protocol`, not released):
  - `protocol/` is a crate in its own workspace, so CI builds and tests it without Servo.
    It holds:
    - protocol 2's messages, codec and version check;
    - the rule that a dialog is answered with the button pressed or its cancel button;
    - the message-box layout. The `defaultId` button goes first, which is where Return
      presses on macOS, Windows and GTK; the cancel button goes first when `defaultId` is
      not a button. Only a press reported by its label counts, and Esc, closing the dialog
      or a failure is answered with `cancelId`.

    A request the shell cannot read is answered with `error` when it has an id, so it
    never hangs.

  - `src/native.rs` speaks protocol 2. The shell's `hello` is the first line on the
    sidecar's stdin, written when the sidecar is spawned, after the plugins have started.
    Message boxes use rfd directly, which reports a dismissal apart from a press.
    File pickers come from the dialog plugin. Notifications use `notify-rust`. On Linux
    they report clicks, for up to eight notifications at a time. The menu replaces Tauri's.
    An entry's `role` (undo, copy, paste, minimize, hide and the like) becomes Tauri's
    predefined item for it. The sidecar sends main's quit and close roles as labelled entries
    whose clicks it runs itself, so Quit calls `app.quit()` rather than asking the shell,
    which holds its exit while the sidecar runs. Trash uses the `trash` crate.

    The shell reports the theme. Links come from the deep-link plugin, and second launches
    from the single-instance plugin, keyed by `TAURI_SHELL_INSTANCE_ID` and off when that
    is unset; like a link, a second launch waits for the sidecar's hello.

    For a protocol 2 sidecar the shell holds an OS close, and every OS close is reported.
    A close goes through without a `close-answer` only if the hold began at least ten
    seconds ago and the sidecar has written no line since, so a slow but live sidecar
    keeps its veto. Every confirm is answered exactly once, including when its dialog
    never runs. While the sidecar
    runs, the OS quit (Cmd-Q) does nothing, because protocol 2 has no message to ask the
    sidecar.

  - `capabilities/frontend.json` grants the webview nothing. `build.rs` passes the app's
    command list (empty) to tauri-build's `AppManifest`.
    `protocol/tests/frontend_capabilities.rs` fails in any of these cases:
    - a capability grants a permission;
    - `tauri.conf.json` enables `withGlobalTauri`;
    - `src/` grants a capability in code;
    - `src/` registers a command that list does not name.

  Released as tauri-shell v0.2.0, which `SHELL_RELEASE` pins (step 5's pull request).

### 5. The windowed shell, driven

- WebDriver for the shell's system webview through `tauri-driver` (WebKitGTK on Linux).
- A Linux CI job runs the pinned shell under Xvfb against the built sidecar.
- What the shell does not offer is hidden or says why: the browser pane, protected prompt
  review, and models the host refuses.

_Exit gate:_ a wdio spec in the shell opens a seeded project, sends a message, answers a
command approval through the native dialog's test path, and sees the reply. The renderer is
the same bundle the Electron e2e suite drives. _Deferred:_ the native dialog's test path.
The command approval is the window's own dialog, and the native confirmation that would
follow it comes from protected prompt review, which the shell cannot offer yet (its second
window opens the main page), so the spec turns it off. The gate's spec answers the window's
approval instead; the native path waits on protected prompt review in the shell.

**As built (step 5, in progress).**

- **The engine for WebDriver.** The pinned shell renders with Servo, which `tauri-driver`
  cannot drive. tauri-shell gains a `system-webview` build
  (`cargo build --no-default-features --features system-webview`): the same shell on
  Tauri's wry runtime, which is WebKitGTK on Linux. `scripts/tauri-shell.mts` takes an
  engine. The `system-webview` engine comes from `COPSE_TAURI_SHELL_WEBVIEW_BIN`, or from
  the pinned release's `tauri-shell-webview-linux-x86_64.tar.gz` once a release carries
  one.
- **The suite.** `wdio.shell.conf.ts` runs `tests/e2e-shell/` (`pnpm test:e2e:shell`, after
  `COPSE_SHELL_E2E=1 pnpm build:servo`). Each worker gets a throwaway profile and a
  throwaway HOME, so no agent configuration of the developer's is read. The worker starts
  `tauri-driver` with that environment, and WebKitWebDriver launches the shell. A relaunch
  first stops the profile's sidecar, as quitting the app would, because closing the shell's
  window does not stop it. The end of a session stops the profile's sidecar and turn host,
  and nothing else, before it removes the profile.
- **The e2e bridge in an e2e shell build.** `window.__copseE2e` needs `COPSE_E2E=1` in the
  webview, which inherits no environment. The sidecar puts `copseE2e=1` on the boot URL,
  and `ws-bridge/e2e-env.ts` copies it into the bundle's stub `process.env`, as
  `perf-env.ts` does for the perf tracer. That build also opens the bridge's `test:`
  channels on the WebSocket. Both are compiled out unless `COPSE_SHELL_E2E=1`, and a plain
  shell build still fails if a scenario marker is left in it.
- **The gate.** `tests/e2e-shell/shell-turn.e2e.ts` opens a seeded project in the shell's
  window, sends a message, and approves the `run_shell` approval it raises in the window.
  The turn runs in the host, and the spec sees the reply. Protected prompt review and the
  agent's browser are off, as the shell offers neither. The command approval is the
  window's own dialog; with protected confirmations off, no native confirmation follows it.
- **Found on the way.** The shim lacked `shell.beep`, `app.setBadgeCount`,
  `app.getAppMetrics` and `app.setAsDefaultProtocolClient`. The alert that comes with every
  approval called the first two, so it threw before the approval was registered, and an
  answer from the window settled nothing. `electron-shim/shell-coverage.test.ts` now fails
  when main calls a member of `shell` or `app` that the shim lacks.
- **The launcher.** `pnpm servo` sets `TAURI_SHELL_INSTANCE_ID` to an id per profile
  (`scripts/lib/tauri-shell-instance.mts`, a hash of the profile path). A second launch on
  the profile is then handed to the first window, and launches on other profiles run
  apart.
- **Still to do:**
  - The Linux CI job, which needs a tauri-shell release with the `system-webview` asset.
  - Hiding, or explaining, what the shell does not offer. With protected confirmations on,
    the protected prompt review window opens the main page instead of refusing (see
    "Protected prompt review in the shell" under step 6).

### 6. Exit gate: kill, relaunch, reattach

`tests/e2e/shell-client-reattach.e2e.ts`, on an isolated profile with the mock provider and a
scripted hold in the host (the `test-scenario` verb):

1. Launches the shell and sends a message from its window. The host accepts the turn and
   writes its dispatch record.
2. Kills the Rust shell and its sidecar with `SIGKILL`.
3. Checks the host is still running and holds the thread's lease, and that the thread's files
   show no write from the dead client after the kill.
4. Relaunches the shell. The window shows the thread running, with the output so far.
5. Releases the hold. The turn finishes in the window.
6. Finds one user message, one reply, no Retry card, one dispatch operation for the turn, and
   no turn run by the sidecar.

The same steps run headless (sidecar only, a WebSocket client in the renderer's place) on
every pull request; the windowed run is the gate.

**As built (step 6).**

- **The sidecar quits when its shell goes.** A shell that quit, crashed or was killed left its
  sidecar running, with no window and still holding the profile, so the next launch was handed
  to a client nobody could see. The sidecar now quits once the shell's end of stdin closes,
  unattended, through main's SIGTERM path (`sidecar/unattended-quit.ts`, which it already took
  on losing the profile). A turn in the host goes on. `smoke:shell-confirm` checks it exits 0,
  unlocks the profile and leaves the host running.
- **The windowed gate.** `tests/e2e-shell/shell-reattach.e2e.ts`. The mock turn answers once
  (text and a `read_file`), then holds. The spec kills the shell and the sidecar with SIGKILL
  (the sidecar found by its bundle path and the profile in its environment, the shell as its
  parent). It then checks:
  - the host is alive, and holds the thread's writer lease, unreleased;
  - the thread is still `running`, and nothing but the lease has changed in the thread's
    directory for three seconds after the kill.

  `browser.reloadSession()` relaunches the shell. The relaunched window shows the first
  answer, with Stop up. Releasing the hold finishes the turn there. The checks at the end:
  - one prompt and one reply, with no Retry card;
  - the dispatch record is `ended` under the same `operationId`;
  - the host log shows one `turn starting` for the thread, from the same host pid.

  A client-only sidecar runs no turn itself, so the turn ran in the host alone.

- **Headless, on every pull request.** `tests/e2e/sidecar-reattach.e2e.ts` runs the same
  steps with two headless sidecars in turn and a WebSocket client in the webview's place. It
  runs in servo-mode's `client-lock` job, beside step 3's gate, and is kept out of the main
  shards for the same reason.
- **Still to do:** the windowed suite's CI job (step 5's, waiting on a release with the
  `system-webview` asset).

### Protected prompt review in the shell: what it would take

Not built. Today, with `protectedConfirmationsEnabled` on, the review opens a second copy of
the main page. The setting is not the only way in, either. These always go through review,
whatever the setting says:

- machine runs (`agent:run-machine`);
- a delegated subthread's first prompt;
- steering a native parent (`agent:steer`);
- continuing an interrupted turn on an SSH host.

In the shell each of these opens the main page and waits, and closing that window cancels
the prompt.

**Why it opens the main page.** The shim's `loadFile` maps every page but the video decoder
to `tauri.html`, so `protected-prompt.html` never loads. Even if it did, the page could not
answer: the WebSocket allowlist is generated from the main preload, which has no
`protected-prompt:*` channel.

**What the review guarantees under Electron, which the shell must keep.** A page the agent can
influence, the main renderer included, cannot submit a prompt as reviewed. Only a person in
the review window can. Electron gets this from:

- a separate `protected-prompt` partition with its network locked;
- a sandboxed page whose preload exposes four channels and nothing else;
- main accepting an answer only from that window's own main frame (`isWindowMainFrameSender`
  on the real `webContents`, which no page can forge).

**What breaks that in the shell.** Every window authenticates with the same per-launch token,
and a client names its own `winId` in its `hello`. The main page has the token in its boot URL,
so it could connect a second socket as the review window's id and submit. Opening the
channels alone would make the review worse than refusing it.

**The work, roughly in order:**

1. **Refuse it for now.** In client-only mode with a shell attached, every path that would
   open the review should refuse, with a reason the window shows. The settings toggle should
   be hidden, or say the shell lacks it, as the step 5 notes ask. This is small and sidecar
   only. The table above says "refused in the shell, as now", and today that is not true.
2. **A credential per window.** The sidecar mints a token for each window and puts it only in
   that window's boot URL. A `hello` must present the token of the `winId` it names, so the
   main page can bind only window 1. This is a `ws-server.ts` and shim change, with unit tests
   and a smoke check that window 1's token cannot bind the review window.
3. **An allowlist per window kind.**
   - The review window may invoke only `protected-prompt:submit`, `:cancel` and
     `:interrupted`, and receives only `:seed` and `:interrupt`. Generate the list from
     `preload/protected-prompt.ts`, as `shell-channels.mts` does from the main preload.
   - The main window may not invoke a `protected-prompt:*` channel at all.
   - The shim's `makeIpcEvent` then gives a review answer the review window's `webContents`,
     and `isWindowMainFrameSender` means what it says.
4. **A shell page for the review.** `build-tauri.mts` emits a `protected-prompt` page with a
   minimal bridge that exposes `window.protectedPrompt` over the socket and nothing else, under
   a CSP that allows connecting only to the loopback socket. The shim's `loadFile` maps
   `protected-prompt.html` to it.
5. **Isolation in the shell** (a tauri-shell change, so a protocol bump and a release):
   - `create-window` gains `parent` and `modal`, so the review sits over its window and blocks
     it, as Electron's modal child does.
   - The shell refuses navigation and new windows for that window.
   - It gives that window its own storage, or none (wry's incognito, or a data directory per
     window), since the main page shares its origin and so its storage.
   - Developer tools stay off.
6. **Tests.**
   - Unit tests for the per-window tokens and allowlists.
   - A headless smoke check: window 1 cannot bind as, or speak for, the review window; the
     review window can submit only its own seed.
   - A windowed spec: with review on, Send opens the review window (tauri-driver switches to
     it), Submit sends the turn, and the reply arrives. Step 5's deferred native-dialog path
     can then be gated too.

Items 1 to 4 are sidecar and build work in this repository. Item 5 needs a tauri-shell release.
Item 1 can ship alone, and should come first.

## Risks

- **The engine.** The Servo runtime costs about 2.6 times Electron's memory at idle
  (`tauri-servo-migration.md`), carries engine patches, and has no WebDriver yet. Tauri's
  system webview avoids the patches but brings three engines to test against.
- **CI cost.** A Servo build is about twenty minutes. It runs in the public tauri-shell
  repository, on its free standard runners, so agent-pane only downloads the pinned binary;
  each shell-link change still costs a shell release. In agent-pane, the headless gate costs
  what a unit job costs; the windowed Linux job runs under Xvfb with software rendering and is
  slow; macOS runners bill at a multiple of Linux minutes in a private repository, so a macOS
  shell job per pull request is the expensive part. Signing and notarising the shell on macOS
  needs secrets in the public repository's release workflow.
- **The keychain on macOS.** The data key's keychain item was made by the signed Electron
  app. The shell's bundled Node is a different binary, so macOS may ask the user before it
  lets the sidecar or the host read the item, or refuse it. This needs a test on a signed
  build before step 3 ships.
- **Native modules twice.** node-pty and the sandbox runtime are built for Electron's ABI
  today; the shell needs plain-Node builds of each, and a mismatch fails at start.
- **The profile lock.** If the shell's lock and Electron's disagree on some platform, two
  clients write the same stores. Step 3's gate covers Linux and macOS. Windows has no
  `SingletonLock` file, so the shell does not start there until a shared lock exists.
- **A thinner shell than the app.** With the browser pane, protected prompt review and some
  models missing, the shell is a second-class window under decision 3.

## Decisions

1. **Engine (user, 6 Dec):** Tauri's system webview (WebKit on macOS and Linux, WebView2 on
   Windows), driven by `tauri-driver`. The patched Servo runtime stays its own track.
2. **CI (default):** the headless gate on every pull request; the windowed Linux gate nightly
   and on pull requests that touch `src/sidecar/`, `shell-link.ts` or the shell pin; macOS
   only before a shell release. Shell builds stay in the public tauri-shell repository.
3. **Turns the host cannot run yet** (ChatGPT-plan sign-in, remote agents, models from a
   plugin with its own runtime, the agent's browser tool) **(default):** the shell refuses
   them with a clear message now, and each moves into the host as its own follow-up.
4. **Who gets the shell (default):** a developer build through R11. Packaging, signing, the
   updater and a public download are a later phase.
