# Roadmap: one harness worker that runs anywhere

**Active.** The phase descriptions record implemented slices and their limits. Each phase
points to the plan that owns its detailed decisions and exit gates.

## The target

Every place a thread runs becomes the same Copse harness worker: the headless agent loop,
holding the writer lease on the threads it owns. Windows, the phone and any future shell are
clients. They attach, watch, answer decisions and detach, and never own a turn. Where the
worker lives (this machine, an SSH host, a container or a cloud machine) is a deployment
choice, not a separate product.

```text
 Clients (attach, detach, never own a turn)        Harness workers (same bundle, any host)
 ──────────────────────────────────────────        ───────────────────────────────────────
  Desktop window ─┐                                 ┌─ Local worker        outlives the app
  Phone / web ────┼── one protocol ───────────────► ├─ Worker on SSH host  laptop can close
  Other shells ───┘   chunks, checkpoints,          ├─ Worker in container attachable
                      decisions, store writes       └─ Worker on cloud box detached
                                                         │
                                                         ├─ thread store + per-thread lease
                                                         └─ external ACP agents it hosts
```

Three rules hold in every phase:

1. **Only the lease holder writes a thread.** Any process may read and stream it.
2. **Nobody watching is normal.** Decisions go to whichever client is attached. With none
   attached they defer, and they never wait on a dialog nobody can answer.
3. **No new listening surface.** A remote worker is reached over a channel that already
   exists (the SSH ControlMaster, the container's stdio link, the relay the phone uses), never
   a new open port.

## Where things stand

| Piece                          | State                                                                                                                                                                                     |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-thread writer lease        | Built (`writer-lease.ts`). Epoch checks at store write sites and leases on writes outside a turn are still open.                                                                          |
| Worker bundle without Electron | Built twice: the turn worker (`dist/main/turn-worker.js`) and the container worker (`thread-container-worker.cjs`).                                                                       |
| Local worker after quit        | Built. A confirmed quit hands each running turn to a worker, and the next launch follows it.                                                                                              |
| Attach and stop                | Built for local workers over a Unix socket (`turn-worker-socket.ts`): snapshot, chunk stream, stop.                                                                                       |
| Container run host             | Built. Its own process and socket, survives quit, reattaches on launch. Not yet the same protocol as the turn worker.                                                                     |
| Unattended decisions           | Deferral mode and the deferred queue exist. The review surface for deferred items (`deferred-approvals.md` D2) is missing.                                                                |
| Remote and external turns      | SSH and ACP workers are implemented ([#4578](https://github.com/copse-dev/agent-pane/pull/4578), [#4594](https://github.com/copse-dev/agent-pane/pull/4594)). See R3–R4 for their limits. |
| Resident host                  | Local turns run in the host by default ([#4673](https://github.com/copse-dev/agent-pane/pull/4673)). See R1–R2 for supported decisions and the protocol.                                  |
| Other clients                  | Phone access after quit, browser chat and the desktop shell have implementation and test coverage. See R7, R9 and R11 for the separate device gates.                                      |
| Managed machines               | See R8 for providers and limits and R10 for the move-and-return gate ([#4664](https://github.com/copse-dev/agent-pane/pull/4664)).                                                        |

## Phases

Each phase ships on its own and leaves the product better. The order puts the shared pieces
first, so later phases reuse them instead of inventing their own.

### R1. Every local turn in a resident worker

_Unlocks:_ a crash, kill or fault of the app never interrupts a turn. _Owner:_
`local-turn-worker.md`, "Every turn in a turn host" (H1 to H5).

A resident turn host per profile runs every turn from its first step, with the app falling
back to its own loop for anything the host cannot run. This is where the protocol gains its
missing verbs: dispatch a turn, interactive approvals, staged diffs, SSH password prompts,
shared-store writes and profile changes. Container slice C3 lands alongside.

_Exit gate:_ an e2e kills the app's main process mid-turn, relaunches, and sees the turn
finish once with no Retry card. Then the host is on by default.

_As built:_ the gate is `tests/e2e/turn-host.e2e.ts` (H5). Since H6 the switch is in
Settings → Agent, off by default until three relays land: a host turn cannot yet use the
agent's browser, the canvas sink and mirror, or native steering, which live in the app's
process (`local-turn-worker.md` H6 lists them and the specs that still fail with the
switch on). H6 also closed the background-task gap: a host turn's background commands keep their task
records in the app's supervisor over the host line, replayed on attach, and the app's
startup reconciliation leaves a task alone while a live host holds its command. With no app
attached the host keeps the command and its calls wait for the next app. An SSH project's
turns go to its host's worker (R3) only with a switch of their own, `sshTurnsRunOnHost`
(Experimental), off unless turned on; a profile that had saved the one switch on before
keeps them there.

### R2. One protocol, written down

_Unlocks:_ every later phase talks to a worker the same way. _Owner:_
`client-server-split.md` step 1 (the published schema) and this roadmap.

R1's verbs become a versioned, transport-neutral schema beside the existing API schema
(`dist/schemas/api-protocol.schema.json`). On connect, client and worker exchange versions
and capabilities: which tools the worker has, its sandbox state, and whether it can host
external agents. A client refuses to send a turn to a worker that lacks what the thread
needs. The container run host moves onto this protocol, so its socket stops being a second
dialect.

_Exit gate:_ the turn host and the container run host both pass one conformance suite for
the schema, driven over a plain socket pair.

_State (27 November 2026):_ built. Both hosts open with `hello` and say what
they can run (`worker-protocol/worker-capabilities.ts`): their roles, the kinds of model
beyond Copse's own loop, plugin runtimes and the OS sandbox. The app checks a turn's needs
against what the turn host said before it sends the turn, so a turn that would lose a
plugin's tools or its sandbox stays in the app. The protocol is generated from the line
schemas into `dist/schemas/worker-protocol.schema.json`, with a committed manifest
(`schemas/worker-protocol.manifest.json`, `pnpm run gen:worker-protocol`) of each message's
top-level fields that a test pins.
`worker-conformance.test.ts` drives both hosts over a real local socket with raw lines.
The published schema gives the payloads the line passes on unread (stream chunks, snapshots,
container records) the API protocol's types, and a host's thread prompt the window's command
type less the fields the app adds. A task call is published only as the fields the app checks
before it acts: its full input and result types are not in the API protocol yet. Describing
them in full is open, for R3, before a worker on another machine writes task calls.
The exit gate is met. One part moves to R5: the container run host still reports a run's
progress as its own log and phase lines, and carries the turn stream only once it relays the
guest's loop.

### R3. A worker on the SSH host

_Unlocks:_ an SSH thread keeps running with the laptop closed or asleep. _Owner:_
`cross-device-harness-offload.md` O0 and O2.

Today an SSH thread's loop, approvals and transcript stay on the laptop, and only the tools
run on the host. Here the worker bundle is installed on the host, version-matched to the app,
with the same consent flow the remote file watcher install uses. It runs there, holding the
lease, and the app attaches to its socket through the existing ControlMaster forward.

Two choices need deciding before building:

- **Where the thread lives.** The worker owns the transcript, so the authoritative thread
  files sit on the host. The laptop keeps a read-only mirror that it refreshes on attach, so
  the thread list works offline. Recommended over keeping the store on the laptop, because a
  worker that has to reach the laptop to write has not offloaded anything.
- **Credentials (decided 27 November 2026).** Keys stay on the laptop by default: the
  remote worker's model calls go through the laptop, so a run pauses while it sleeps. The
  user can opt a host in, per provider, to holding a key for its turns (the offload plan's
  decision 8), and only then does a run carry on with the laptop closed. As built (step 4)
  the host takes the laptop's own key once the user turns its switch on, or, as the
  advanced option, a long-lived key the user made for that host alone. Either is used only
  in the worker's memory for each turn.
  So R3 builds both paths: an inference relay over the forward, as container runs already
  proxy model calls through their host (`host-inference.ts`), and the opt-in key lease.

_Exit gate:_ start a turn on an SSH thread, close the laptop for ten minutes, reopen it, and
find the turn finished once with its transcript complete.

_State._ R3 is built in five steps:

1. **The worker on the host (done).**
   - The turn host is bundled self-contained as `dist/main/ssh-worker.cjs`, with the
     sandbox runtime packed beside it and the OS keychain stubbed out, so it runs on
     the host's own Node (22.13 or later).
   - `src/main/services/ssh-worker/` checks that Node, asks once per app run, uploads
     the build when the host lacks it (to `~/.copse/worker/<build>/`, hash-checked and
     renamed into place whole), starts it detached and forwards a local unix socket to
     the one it serves over the ControlMaster.
   - `tests/e2e/ssh-worker-start.e2e.ts` runs this against the fake SSH host and gets
     the worker's hello over the forward.
   - Nothing sends it turns yet.
2. **The inference relay (done).** The worker starts with `--relay-inference`, so every
   model call it makes (`buildProvider`) goes over the line as `infer` to the app that
   attached last, which builds the provider with its own keys and streams the reply back
   (`turn-host/host-inference-relay.ts`, `turn-host/app-inference.ts`; turn host
   protocol 3). With no app attached a call waits for one, so a turn pauses while the
   laptop sleeps; an app that goes away mid-reply, or goes quiet for 10 minutes (it says
   `infer-alive` each minute while it works), fails that call. The worker keeps at most
   8 calls open and holds the rest; a call too large for the line fails before it is
   sent. The app answers only a host of its own version that said hello on that line,
   and redacts known keys from any error it sends back.
   Each call names the thread whose turn makes it (protocol 4); a call outside a turn is
   not sent. A call goes to the app that sent the turn while that app is attached, else
   to the latest app of the worker's own version: one that only asked the version, or
   never said hello, gets no calls and no turns. The line reader scans each chunk once,
   so a long call costs its length.
   Still open: a relayed provider carries no compaction identity, an error's provider
   status does not cross the line, and model calls that bypass `buildProvider` are not relayed.
3. **SSH thread turns run on the host**, with the thread store there and a mirror kept on
   the laptop (the user's choice, 2026-11-28). In parts:
   - **A profile that outlives builds (done).** Every build serves
     `~/.copse/worker/profile/`, which is the worker's `COPSE_DIR`. The app first only
     asks which version serves it (a `probe` hello). A worker of a newer Copse is left
     alone, and the user is told to update. One of an older Copse is told to retire, and
     the start is retried until this build's answers; its turns wait for an app of its own
     version, which an update leaves none of, so after five tries they are stopped. Builds
     no running process was started from, and not uploaded in the last ten minutes, are
     then removed. Two builds that share a version number (developer builds) count as
     one.
   - **The thread on the host, and turns go there (done, behind Experimental).** With
     "Run an SSH project's turns on its host" (Settings → Experimental) on, an SSH project's prompt starts its host's
     worker (`ssh-worker/ssh-turn-hosts.ts`), which gets the project as its own, rooted at
     the remote path with no SSH host, so its tools run there directly, and the settings
     the renderer may write, which hold no keys, less those naming other machines or
     carrying an agent's environment (`ssh-worker-seed.ts`). Before each turn the host
     is given the laptop's copy of the thread's history, after the laptop takes the
     host's when the host has more (a turn the worker ran by itself); so a turn the app
     ran while the host was unreachable is kept. The turn streams to the window over the
     forward, and once it ends the laptop's copy is brought up to the host's through the
     thread store. A copy back that still shows the turn running is settled interrupted.
     A second prompt for a thread running there is refused rather than run in the app,
     and so is one while a turn holds the thread's lease there, or when the two copies
     went apart (the user forks it); so the copies never fork silently. A line that
     drops mid-turn waits for the host's lease before the copy back. Stop reaches the
     host, even while the thread is still being given to it. The copy back keeps what
     is the laptop's in the thread's meta: a queued prompt, a draft, links, a rename,
     and anything naming the laptop's worktrees or agents. Nothing the worker sends
     changes the laptop's settings or projects, prompts another thread, records a process
     on the laptop, or answers its SSH logins. A turn the worker cannot take runs in the
     app as before.
   - **What the app answers for the host (done).** The app answers a host's model call
     only for a turn it sent that host, on that turn's model or one of the role models
     its settings name, within 40M estimated tokens a turn (what each call sends and the
     most it may get back) and four hours. The one continuation of a turn a host was cut
     off in (R8 step 5) is answered within what that turn had left of both, not a fresh
     allowance, and only when the app's own note of the turn allows it. Questions,
     diff reviews and instruction notices are answered only for that turn's thread and
     project; a question cannot offer workspace trust, and shell output the host sends is
     dropped. A worker that says it cannot run the turn (`turnCannotRunOn`) is given
     nothing of the thread. Commands there still ask the user each time (the worker is
     started with `--commands-unsandboxed`, so it never runs one unasked), and background
     commands are refused with a message saying to run them in the foreground. A thread
     the host still holds after its line went stays running in the list; Stop reaches it
     there, and quitting the app stops every SSH turn. A refused prompt shows why in a
     toast and keeps a queued prompt queued, and a delegated prompt for a thread running
     there is refused. The copy back keeps the laptop's model choices, and the host's
     copy can only raise the thread's usage counts. The two copies are matched by a sync mark
     (`ssh-host-sync.json`): the side that moved since the last copy wins, and both moving
     is refused as a fork, except when all the laptop added is prompts the host refused while it ran a turn of
     its own, and the one being sent: those go after the host's turn. A prompt that is
     neither may have run here and been cut off, so it still counts as a fork.
   - **Still open in step 3:**
     - a turn the worker starts by itself (a wake) is seen at the thread's next turn, not
       live, and a line that reconnects mid-turn does not stream the rest of it;
     - a lost line cannot check the worker's pid, so such a turn is left to the user
       (Continue) rather than guessed;
     - a thread the host holds after its line went shows running, and is followed there
       again once the host is connected (step 5);
     - each turn copies the whole thread history both ways, not only what changed;
     - a thread deleted on the laptop stays in the host's store;
     - commands on the host run unconfined once the user allows them, as an SSH thread's
       do today, and background commands do not run there.
4. **The opt-in key lease.** Built. Each host's row in SSH settings has a switch, "Keep
   running while this computer is closed", off by default (decided 29 November 2026,
   replacing the 28 November rule that only a key made for the host could go). Turned on,
   the host's turns take the laptop's own keys; turning it on asks in a native dialog that names the host's address, so the renderer alone cannot opt a host in. As the advanced option, the user can save a
   provider key made for that host alone, which can be revoked at the provider without
   touching anything else; a saved key is used instead of the laptop's, even with the
   switch off. The keys are kept encrypted by the OS keyring (`ssh-host-keys.ts`), and
   removing the host forgets them and the switch. A key, and the switch, is bound to the address the host had when it was saved, so editing the
   host to point elsewhere, or a new host reusing its id, does not hand the key on. Each SSH turn resolves its model and the role models its settings name; each
   one whose provider the host has a key for (its own, or the laptop's with the switch on) goes in the dispatch (`keys`, protocol 5) with
   the resolved provider and the key. The worker makes those models' calls itself
   (`host-inference-relay.ts`), in memory, until the turn ends or four hours pass; every other
   call is still relayed to the app. Local servers are never leased. Leased calls are
   charged against the same 40M-token turn budget as relayed ones, by the worker, and the
   app logs which providers' keys went to which host for which thread.
   - **Still open in step 4:** a turn the worker starts by itself (a wake) gets no keys, so
     it still needs the app; a key revoked at the provider shows as that provider's own error; the expiry is the
     app's clock read by the host's; the host's login environment chooses the provider
     endpoint, as it does for anything that account runs.
5. **The exit gate (done).** `tests/e2e/ssh-turn-laptop-closed.e2e.ts` starts a turn on
   the fake SSH host, holds it at a command approval there, kills every process of the
   app and its forwards, reopens the app, and finds the turn finished once: one prompt,
   the command's output, one reply, no Retry card.
   What it took: the app keeps a note beside its copy of the thread of each turn it
   gives a host (`ssh-host-turn.json`: the host, when, and the models the turn may
   call), cleared at the copy back. At launch an SSH thread that still shows running
   with such a note is not called interrupted or continued here; it waits for its host
   (running in the list, Stop reaching the host), and once the host is connected,
   which opening its project does, the app follows the turn there: it answers the
   prompts the host asks again and its model calls, within the noted models and the
   four hours from the note, and copies the thread back when the host lets go. A line
   lost during a turn, a first run's or a follow's, goes back to that wait with what the
   turn already spent, and a Stop pressed while the host is out of reach is sent once it
   is back; the note is written again each time a turn spends another twentieth of its
   budget, so a relaunch goes on from near where it was. Past the four hours the app answers
   nothing more for a held turn; it only looks whether the host let go, to bring the
   thread back, for up to eight hours from the turn's start, then waits for the next
   connection.
   - **Still open in step 5:** reaching the host again asks once more, in that app run,
     to use its worker; a relaunch may give a turn back up to a twentieth of its token
     budget, spent since its note was last written; a host gone for
     good leaves its noted thread running here, with no way yet to let it go. A turn a
     quit stopped is not noted, so the next launch continues it as before (from a copy
     here that lacks the host's part of the cut-off turn, which the next seed refuses as a
     fork, as before this step); a quit's 10-second drain clears the notes even if the
     host never confirmed the stop; a second Copse attached to the same host account
     answers, and refuses, the first one's prompts. An app that died between noting a
     turn and sending it leaves a note of a turn the host never had: the next launch's
     follow finds the thread free there and settles it interrupted here, with its Retry
     card, but after the launch's own pass over interrupted turns, so it is not continued
     by itself.
   - Every copy back (`catchUpFromHost`) takes the host's copy only where it is ahead: a
     prompt queued or refused here meanwhile goes after the host's turn, one written
     while the host's copy is on its way is merged rather than written over, and a copy
     here that went on otherwise is kept.

   The exit gate is met: a turn waits on the host while the laptop is gone (or goes on,
   with the host's switch on) and is found finished once when it comes back.

### R4. External coding agents inside the worker

_Unlocks:_ Claude Code, Codex and other ACP agents survive a quit and, on SSH, the laptop
closing. _Owner:_ `acp-session-continuity.md` (phases 1 and 2) and `acp-over-ssh.md`.

The worker hosts the ACP session in place of the app's main process, locally (after R1) and
on the SSH host (after R3). Session resume covers the cases where the agent itself restarts.
This removes the largest remaining "runs in the app only" exception.

_Exit gate:_ an ACP thread keeps running through an app quit and reattaches with its session
intact.

Steps:

1. **This computer (done).** The resident turn host says in its hello that it hosts
   external agents, and runs an ACP turn as it runs Copse's own: the agent's session lives
   in the host's session pool, so the agent is the host's child and outlives the app with
   it. Its permission requests go to the window through the host's approvals, and come
   back to the next window when the app was gone. The one-shot turn worker still leaves
   these turns for the next launch. `tests/e2e/turn-host-acp.e2e.ts` is the exit
   gate here: the app is killed while the agent waits on a permission, the next window
   answers it, and the next turn finds the same agent session.

   One process holds a thread's agent at a time (`acp/acp-session-owner.ts`). Before the
   host runs an agent's turn, the app lets its own copy of that thread's agent go. Before
   the app runs one (a machine continuation, a delegated prompt, a turn the host refused),
   it asks the host to let its copy go (`release-agent`). While either copy still works,
   the turn stays where that copy is, or is refused as busy. A host of another version is
   asked too, and a retiring host waits for its agents to finish before it exits. An
   agent's own work keeps the host up for at most 30 minutes. A busy answer is asked
   again once after 2 seconds before the turn is refused, since a refused turn is queued
   again at once. A turn the agent starts on its own in the host (a wake, or a tool call
   that finished after its turn ended) takes the thread through the host's dispatcher,
   and first waits for an attached app to let its copy go, asking again every 5 seconds
   for up to 30 minutes before it claims the thread. Stop reaches such a turn there, from
   an app of any version, and a quit stops it before the host says it has stopped
   everything. Such a turn keeps the host from exiting idle. The app checks that the
   agent is free before a turn writes anything or runs its hooks.

   Still open:

   - The automation worktree check counts only agents in the app. An agent still working
     in the host on a worktree thread does not hold that worktree.
   - A host turn's writes to shared profile stores (permission grants, say) are kept only
     in the host's memory while no app is attached. This applies to every host turn.
   - A host turn whose agent needs a terminal sign-in fails with the error. It does not
     offer the in-app sign-in.
   - A tool call the agent reported and never settled leaves its session busy. For
     another process that lasts until the agent has been quiet for 30 minutes: until
     then the thread's turns there are refused, and the host stays up. The pending ids
     are not cleared when a turn ends.
   - Quiet time is the only test: an agent's background tool that sends nothing for 30
     minutes (a silent build) counts as idle, and a release or the host's exit ends it.
   - A thread's agent moving between the app and the host starts fresh there, from the
     thread's transcript, rather than resuming its session.
   - A Stop that arrives while the app is letting its own copy go, before the turn
     reaches the host, is not seen by that turn.
   - The app's copy is let go before the host accepts the turn, so a host that then
     refuses it leaves the next turn in the app to start the agent again.
   - A host's own turn that waited out those 30 minutes, or a late tool result that
     arrives while another turn of the thread runs in the host, is dropped.

2. **The SSH host (done).** Copse's worker on an SSH host (`--relay-inference`) says it
   hosts external agents too, and runs an SSH thread's agent turn as step 1's host does,
   with the agent as its own child on the host. The agent's CLI, sign-in and files are
   the host's, as for an agent the app starts there over SSH (`acp-over-ssh.md`). The
   worker finds the agent with the same probes, run on the host itself
   (`acp/acp-host-agent-path.ts`): the login PATH, an interactive login's, or a version
   manager's newer Node. When it is missing, the pinned install is offered through the
   window's approval, as the app offers it over SSH.

   It is gated as the same agent run over SSH is (`acp/acp-host-worker.ts`): never treated
   as seatbelted, so edits are asked about; no native-tool bridge; no thread-scoped config
   dir; and no grant remembered for this computer. A turn the agent starts there on its
   own is tracked even with no bridge, so it is charged to the thread's continuation
   budget and a Stop sent for its thread cancels it. A quit cancels those turns, and the
   host refuses and cancels any more until an app attaches again (the same holds for this
   computer's host).

   The app seeds the worker with that turn's agent only (`ssh-worker/ssh-host-agent.ts`),
   and only when coding agents on the remote machine are turned on. An agent with
   environment variables of its own (a token, say) stays in the app, where its turns run
   as before, so none of its values reach the host. Releases go both ways as in step 1:
   before the app runs a turn of an SSH thread itself, it asks the local host and then
   that host's worker to let the thread's agent go. A host's worker may ask the app to let
   its copy go for a thread of a project on that host. `tests/e2e/ssh-turn-host-acp.e2e.ts`
   is the exit gate: the laptop's app is killed while the agent waits on a permission on
   the host, the reopened app answers it, and the next turn finds the same agent session
   in the same process there.

   Two things this gate found hold for every host turn. An approval the window answers
   for a host turn is logged in the thread by the host alone, since a second line from
   the app made the two copies of an SSH thread go apart. A prompt sent right after a
   followed turn ended has the app look at the host every second for up to 10 seconds,
   rather than refusing the prompt as still running until its next look 15 seconds later.
   The window's answer carries how it settled and which device answered, so the host's
   line says so. The app also saves the thread as running when it gives the host the turn, as
   the next launch waits for the host only for a thread it finds running: a laptop that
   closed within seconds of a host turn starting left it waiting on the window's save.

   Still open:

   - An agent with environment variables of its own runs in the app, over SSH, as
     before. Sending them to the host would need the same opt-in as the host's own key
     (`ssh-host-key-lease`).
   - Permission grants a host turn makes while no app is attached are kept only in the
     worker's memory, as in step 1.
   - A host turn whose agent needs a sign-in fails with the error, as in step 1.
   - A turn on a per-prompt model choice is given the worker before its model is known,
     so one that resolves to a coding agent there finds no agent and fails. Each seed also
     carries only its own turn's agent, so a turn the worker starts itself (a late tool
     result) after a turn on another model finds none either.
   - A turn the agent starts on its own in an SSH host's worker is not shown in the
     window while it runs, so the window offers no Stop for it; a quit is the way to stop
     it.
   - When this run of the app never opened the host's worker, the app takes a thread's
     turn without asking that worker to let its agent go. A worker left from an earlier
     run that still holds the agent then keeps its copy until the agent is quiet.

### R5. Container runs become attachable workers

_Unlocks:_ watch, steer or take over a container run while it runs, and switch it between
attended and unattended. _Owner:_ `thread-in-container.md` T2.

The guest already runs the loop. With R2's protocol, the run host becomes a relay: it carries
the protocol between the app and the guest over the existing stdio link, and the guest holds
the thread's lease. Attended runs ask the attached client. Unattended runs defer, as now.

_Exit gate:_ start a container run unattended, attach, answer one approval in the window,
detach, and see the run finish with its commits on the ref.

Steps:

1. **Attended approvals.** The stdio link gains a control frame. The run host tells the
   guest whether someone is answering, and the guest's approvals cross to the app while
   someone is. A run starts unattended. The window's run view offers "Answer questions
   here", which attends the run from that window until it is switched off or the window
   goes away. Attending only changes who answers a prompt the gate would raise (decision 6
   of `deferred-approvals.md` is a mode, not a policy): the contained-effect rules still
   allow what they allow, and an answer lets the command run inside the container and
   nowhere else. The app shows the guest's request as it shows a host turn's, and never
   saves a grant of its own from it. A question still open when the run goes unattended
   again is deferred, as an unattended one would have been.
2. **Watch.** The guest sends its turn's stream over the link, and the run host relays it
   (with what the turn has said so far on attach), so the window shows the running turn in
   the thread rather than log lines. This is R2's open item for the run host.
   _As built:_ the guest folds its own stream, as it does for the record (A13), and sends
   the recent end of it (`run-watch.ts`: 60 messages, results cut at 2,000 characters,
   under 1 MB) as a `transcript` control message at most once a second while the turn
   moves. The host reads it with the transcript file's own decoder and relocates its
   paths, the run host keeps the latest for a window that attaches mid-run (`state`) and
   relays each new one (`transcript`), and the run's card shows it in place of the log
   until the record's transcript replaces it.
3. **Steer and take over.** A follow-up from the window reaches the running guest, and
   Stop from the thread stops the run.
   _As built:_ while a run goes, the composer's container target stays offered ("To the
   running container"), and a follow-up crosses the link as `follow-up`. The guest takes
   it for its next turn and says so (`follow-up-taken`); once its last turn is over it
   stops taking them, so a late one is refused rather than lost, and the window offers a
   continuation run instead once the run settles. Each follow-up runs as another turn in
   the same container with the history so far, and shows in the run's card as the user's
   message before that turn. A follow-up still queued when the run stops is reported in
   the log. The live card carries Stop, which stops the run as the dialog's Stop does.
   Only text the host sent and the guest took shows as the user's; the guest's own
   `user` messages show as the agent's. A run host says protocol 2 in its hello when it
   does this; the app sends no follow-ups to an older host, and shows none of what it
   relays as the user's.

### R6. Automations run in the worker

_Unlocks:_ schedules and event triggers fire with the app closed. _Owner:_ `automations.md`
and `cross-device-harness-offload.md` O3 and O5.

The automation ticker and the background supervisor move into the resident local worker
from R1. Decisions defer, and the deferred-items review surface (`deferred-approvals.md` D2)
lands here, because unattended runs become common at this point.

_Exit gate:_ a scheduled automation fires and finishes while the app is closed, and its
deferred items are reviewable on the next launch.

Steps (planned 1 December 2026):

1. **Writes kept for the next app.** A host turn's write to a shared store (settings,
   projects, a schedule's run records) with no app attached used to stay in the host's
   memory only. It now waits in a file only the host writes
   (`<profile>/turn-host/pending-store-writes.jsonl`). The host reads the profile with
   those writes on top, so a reread keeps them, and the next app of its version to attach
   is sent them in order and saves them. A host that exits first leaves the file for the
   next host to hand over.
   _As built:_ `pending-store-writes.ts`; `TurnHost.storeWrite` and `attach`.
2. **Schedules fire from the host while the app is away.** One switch in Agent settings,
   under "When Copse closes", "Keep running schedules after Copse closes", off by default (the same shape as
   the SSH host switch). With it on, a confirmed quit with an enabled schedule starts the
   profile's host if needed and hands it the schedules. The host runs the minute clock and
   the scheduled turns, headless and deferring, as the app does for a project with no
   window, and stays up while it holds a schedule. An app that attaches takes the clock
   back. The schedules' run records reach that app through step 1.
   _As built:_ `schedulesRunWhileClosed`, main-only: turning it on asks in a native dialog
   (`settings:set-schedules-run-while-closed`), and a host may never write it.
   `host-schedules.ts` is the host's minute clock. It skips
   any minute an app is open, attached or not (the profile's `SingletonLock` names a live
   app), and rereads the profile before each minute it runs. The automation service runs
   there through `startWithoutWindow`, and each run is a turn the host holds
   (`TurnHost.runScheduledTurn`). A schedule on a model the host can't run is skipped
   there. With `turnsRunInHost` off, an app at launch whose switch is on, or whose profile
   has kept writes, attaches to a host it finds, sends it no turns, gets the kept writes,
   and answers, follows and stops a run still going. A host holds `turn-host/host.pid`
   for its whole life, so a second one can't start while the first boots. A prompt a scheduled run's
   later turns raise (a staged diff, say) waits for the next app, as other host prompts do.
   SSH hosts run no schedules. Neither does a host on Windows, which has no profile lock
   file to show it an app open without attaching, nor a host retiring for an app of
   another version.
3. **Exit gate.** An e2e quits the app with a schedule due, lets it fire and finish in the
   host, relaunches, and finds the run's thread with its deferred items in the Context
   panel's review list (`deferred-approvals.md` D2, read-only today).
   _As built:_ `tests/e2e/turn-host-schedules.e2e.ts` closes the window two to three minutes
   before a schedule's one daily minute, so only the host can run it, and finds the run's
   shell request queued as not run. It found one double run, now fixed: an app reopened in
   the minute the host had just run a schedule read the schedule before the host's run
   records reached it, and ran it again. The host now ends its answer to `attach` with
   `attached`, after the writes it kept and after any scheduled minute it is in the middle of; the app's link counts as connected only then, and
   the app's schedules wait for that (at most 15 seconds) before reading anything.

A scheduled run fired while Copse is closed still fails a background command at once: the
task record is the app's (`local-turn-worker.md` H6), and an ordinary host turn's command
waits for the next app instead, which would hold the scheduled run's thread all night.
Moving the supervisor into the host is later work, as is approving and replaying deferred
items from D2's list.

### R7. The phone attaches to the worker

_Unlocks:_ watch and answer threads from the phone with the desktop app closed. _Owner:_
`mobile-web-experience.md`.

Today the phone reaches the app's main process, which keeps its renderer alive for it. Here
the phone server talks R2's protocol to the worker, so the app does not need to be running,
only the machine. Pairing, revocation and the relay stay as they are.

_Exit gate:_ with the app closed, the phone streams a running turn live and answers an
approval.

Steps (planned 1 December 2026):

Today everything the phone uses runs in the app's main process:

- `mobile-server.ts` holds the HTTPS listener on port 42773, pairing, and the device store
  and certificate in the profile. The relay tunnel comes from `mobile-companion-service.ts`.
- Reads come from `mobile-activity.ts`: the saved threads, plus the running threads and
  pending approvals and questions that `agent-service.ts`, `approval.ts` and `ask-user.ts`
  hold in memory.
- Writes go through the four entries of `MOBILE_WRITE_DISPATCH`: message, stop, approval and
  answer. A message goes to the window's renderer and its queue.

With `turnsRunInHost` on, the running turns and their prompts are already in the host,
relayed to the app.

1. **The host serves the phone while no app is open.**
   - **The switch.** One switch beside the schedules one, "Keep the phone connected after
     Copse closes", off by default. It shows only while Mobile Companion is on.
   - **Hand-off on quit.** With the switch on, a confirmed quit hands the companion to the
     profile's host. The host starts it with the saved address, devices and certificate,
     and holds the relay tunnel if the user chose the relay.
   - **Hand-back on launch.** The app takes the companion back when it attaches. The host
     closes its listener and tunnel first, and the app starts its own once `attached`
     arrives (R6 step 3's handshake).
   - **Pairing stays in the app.** Pairing a new device needs the desktop to approve it, so
     the host serves only devices already paired. It rechecks revocation from the profile
     before each reply.
     _As built:_ `mobileConnectedWhileClosed`, main-only like the schedules switch: turning it
     on asks in a native dialog (`settings:set-mobile-connected-while-closed`), and a host may
     never write it. `host-mobile.ts` checks every 2 seconds and serves the phone
     (`mobile/host-mobile-server.ts`) only while no app is open. The host serves the local
     network only: the relay tunnel stays with the app, because holding it would put the
     sealed device key in the host's memory. The host closes its listener before it sends
     `attached`, and the app starts Mobile Companion again once that arrives (it waits at most
     15 seconds).
2. **Reads from the host.** Activity, projects and saved threads read the profile as they do
   now. Running threads, the live transcript and pending decisions come from the host's own
   turns, through the same functions, because the host runs the same services. The phone gets
   nothing about a thread that the app would not send it.
   _As built:_ `host-approvals.ts` puts the host's prompts where the phone reads decisions,
   answered once only, and takes each away when it settles.
3. **Writes to the host.**
   - Stop ends the host's turn.
   - An approval or an answer settles the host prompt that is waiting for the next app. The
     decision log records the phone as its source, as it does today.
   - A message starts a host turn on that thread, headless as a scheduled turn is, but its
     approvals and questions go to the phone rather than being deferred. If a turn is
     already running, here or in another process, the message waits behind it, written
     only once it runs. A thread on a model the host can't run waits for the desktop.
     _As built:_ `host-phone-messages.ts` runs a phone message on an existing thread as a host
     turn. It claims the thread before writing, refuses an archived thread, and takes at most
     three phone messages per thread, waiting or running; a host with one stays up. New threads
     and images followed in R9 step 2. Host writes to shared stores go through an allowlist
     (`host-store-write-policy.ts`): the while-closed switches, permission settings and the
     host's own switches are refused.
4. **Exit gate.** An e2e on an isolated profile:
   1. Pairs a client.
   2. Starts a turn that waits on an approval.
   3. Quits the app.
   4. From the client, streams the turn's output, approves, and sees the turn finish.
   5. Relaunches the app and finds the phone's decision in the thread.
      _As built:_ `tests/e2e/turn-host-mobile.e2e.ts` runs this twice: once with turns in the
      host, and once with turns in the app, where the host starts at the quit and runs the
      phone's message and its approval itself. After each relaunch it waits for a phone
      session other than the host's, so it fails if the host doesn't hand the phone back.
      It does not yet check the decision log's mobile source or live streaming. The host
      serves no phone on Windows, and this spec has no Windows skip yet (CI runs no Windows
      e2e).

### R8. A worker on a cloud machine

_Unlocks:_ background agents on a machine that is always on. _Owner:_
`copse-cloud-workspaces.md` C1 to C4 and C7.

Provisioning becomes "start a worker on that machine". By this point everything it needs
exists: the protocol (R2), remote install and the remote store (R3), leased credentials (R3)
and unattended decisions (R6). What this phase adds is provisioning, teardown, cost limits
and a deny-by-default egress policy.

_Exit gate:_ C7's: disconnect the desktop during model and tool execution, restart both sides
in adversarial order, and observe one converged task with no duplicate effects.

Steps (planned 5 December 2026):

A machine Copse starts is an SSH host Copse owns (`copse-cloud-workspaces.md` decision 1).
Everything above the transport is R3 unchanged: the worker installs over SSH, the thread
lives in the host's store with a mirror on the laptop, and the host's switch "Keep running
while this computer is closed" works as for any SSH host: off until the user turns it on,
because turning it on sends their API keys to the machine (decided 29 November 2026). What
is new is the machine itself:
starting it, fencing its network, limiting what it costs, and tearing it down.

1. **A machine on Docker.** Behind Experimental, Settings gets "Copse machines", with
   "Start a machine". The first provider is Docker on this computer: free, quick, and
   enough to prove the whole lifecycle without cloud credentials.
   - **Two containers per machine.** A `worker` container runs `sshd` and Node for the R3
     worker, on an internal Docker network with no route out. A `gateway` container sits
     on that network and an outside network of its own (not Docker's default one, so other
     containers on this computer cannot reach it). It forwards one port in, to the worker's SSH,
     published on this computer's loopback only (Docker's plain `-p` would bind every
     interface and put the machine's SSH on the LAN), and is the worker's only way out.
   - **A key per machine.** Copse makes the SSH key pair, keeps the private key in the
     profile (owner-only), and gives the worker only the public key. The host key is
     pinned when the machine is made, so the first connect never asks.
   - **Registered as an SSH host.** The machine appears in the SSH host list marked as a
     Copse machine. Its turns run there through R3.
   - **Owned and reconciled.** Every resource carries `dev.copse.machine=<id>` and
     `dev.copse.machine-profile=<profile id>`. Start, stop and teardown can be repeated safely. Tearing down asks first,
     natively, because a turn running there goes with it. Settings lists labelled
     resources that no record names, and offers to tear them down.

   _As built:_ `src/main/services/copse-machines/`, behind `copseMachinesEnabled`.
   `machine-image.ts` is one image for both containers (`sshd` for the worker, the
   gateway script for the gateway, which runs as nobody with every capability dropped).
   `machine-ssh-keys.ts` makes both Ed25519 key pairs in-process in OpenSSH's own format, so
   nothing needs `ssh-keygen`. A host with `knownHostsFile` is checked strictly against that
   file alone (`hostKeyArgs` in `openssh-transport.ts`). `docker-machines.ts` publishes the
   gateway's SSH port on this computer's loopback only and waits for `sshd` before handing
   the machine over. The gateway already refuses everything its allowlist does not name,
   address literals, names that resolve to private or local addresses, plain HTTP, and
   clients other than the worker; it starts with GitHub only. One machine per profile for
   now. Step 1 alone gave the machine's SSH host row no "Keep running while this computer
   is closed" switch and no keys of its own (its gateway could not reach a model
   provider); step 2 gives both back, off by default as for every SSH host. The row is
   marked as a Copse machine and has no Remove; Tear down
   in "Copse machines" removes the machine and its host together. Tear down removes Docker
   resources only for a machine this profile records or one Docker lists with this
   profile's label, and the native dialog names the machine. A machine left running when the Experimental switch goes off
   is still listed, so it can be torn down. A new image build removes earlier machine
   images that no container uses. `docker-machines.integration.test.ts`
   (`COPSE_MACHINE_E2E=1`, run by the `copse-machines.yml` workflow) starts a real
   machine, logs in with the pinned key, reaches `github.com` through the gateway (which
   logs the admitted CONNECT), is refused `example.com`, finds that a direct connect to a
   public address literal fails with the proxy unset, and tears it down.
   `settings-copse-machines.e2e.ts` covers the Settings UI with Docker either up or down.

2. **Deny-by-default egress.** The gateway is an allowlist proxy built from the container
   run's rules (`egress-rules.ts`). The worker reaches the outside only through
   `HTTPS_PROXY`, and the proxy reaches only:
   - the model providers the machine's turns use;
   - `github.com` for the thread's repository;
   - registries and hosts the user grants for that machine.

   Refusals are logged on the machine and shown in its row, with a one-click grant. Cloud
   metadata addresses and private networks are refused whatever the grants say.

   _As built:_ the machine's row lists what it may reach, each with Remove, and what its
   gateway refused lately, newest first and once per destination, with Allow for an
   allowlist refusal; with the Experimental switch off the lists show without either button. Allowing asks natively, because anything on the machine can then
   connect there. Rules are the container runs' grammar (`parseEgressRule`, so no `*.com`),
   at most 64. The machine's SSH host row has the while-closed switch and its own keys
   again, off by default; turning the switch on asks natively, and on a machine the
   dialog says the gateway will also admit those keys' providers. When a turn on a
   machine is given keys, the HTTPS endpoints of their providers are admitted before the
   turn takes them (`observeSshHostKeyLeases`, `admitLeasedProviders`); they stay
   allowed, listed with the rest, until the user removes them. If the gateway cannot be
   told, the turn still gets its keys and the app logs why. The gateway rereads its rules on SIGHUP and closes the
   tunnels already open to a destination they no longer name, so Remove takes effect at
   once. A stopped machine's gateway gets the new file without the signal and reads it
   when it starts, and Start rewrites the file from the machine's record first, so the
   row and the gateway never disagree. Allow checks the rule and the machine before it
   asks, and the prompt names both.

3. **Cost limits and teardown.**
   - **An idle limit**, enforced on the machine, so it holds with the laptop closed. After
     4 hours with no turn (the user can change this), the machine stops itself.
   - **A hard limit.** Each machine also has a total lifetime (default 24 hours). At its
     end the machine stops itself, on the machine, whether or not Copse is running, and
     Copse tears it down the next time it runs. A stopped cloud machine still bills for
     its disk and address until it is deleted, and Copse can only delete it while Copse
     runs, because no account key is put on the machine (see step 4). Starting a cloud
     machine says so, and so does its row.
   - **A status row** per machine: provider, size, uptime, the time left on each limit, an
     estimated cost, and Stop and Tear down.
   - **At most one running machine** by default.
   - **Quitting** with a machine running says so, and the machine keeps running.

   _As built:_ the worker runs under Docker's `--init`, which reaps orphaned processes
   and passes `docker stop`'s signal on, and its main process is a watchdog
   (`machine-watchdog-script.ts`) that runs `sshd` and holds both limits on the machine.
   - **The end time is the cap.** 24 hours after the machine started, it stops whatever
     runs. The time is in the container's config, out of the worker's reach.
   - **The idle limit is best-effort.** The machine counts as busy while an SSH
     connection from the gateway is open, or while something under the worker's home
     (`~/.copse`, the R3 worker's store, worktrees and turn host heartbeat) was written
     lately. Writes dated in the future are ignored, and `node_modules` and `.git` are not
     walked. The turn host's heartbeat (`worker/profile/user-data/turn-host/host.pid`) is
     read first. The gateway forwards SSH only from the outside network, so the worker
     cannot hold a connection open to itself through it. After 4 hours of neither it
     stops. Agent commands run as the same user as the
     R3 worker, so something they leave running can keep the machine from going idle; the
     end time still stops it.
   - **Stopping is exiting 0.** The containers restart only `on-failure`, so a machine
     that stopped itself stays stopped, also after Docker or the computer restarts, and
     its row says so. `sshd` dying on its own is restarted. The gateway exits too once its
     worker has been gone for three minutes.
   - **The app reads the containers.** A machine recorded as running whose worker has
     exited or is gone shows as stopped, with Start. The quit notice asks Docker (for a
     few seconds at most) and appears only for a machine whose worker runs; it gives the
     idle limit and the end time.
   - **Nothing is torn down unasked.** Unlike the plan above, the app does not remove a
     machine past its end time: on this computer's Docker a stopped machine costs
     nothing, and the remote worktree and any while-closed turn not yet mirrored exist
     only on it. Its row says it has ended and keeps its files until the user tears it
     down, which asks natively. It cannot be started again. For a cloud machine (step 4),
     which bills while it exists, this needs revisiting, such as a short start to copy
     work off before teardown.
   - Each row shows the limits, the time left, and the cost, which on this computer's
     Docker is nothing. A machine made before limits (no end time recorded) says it runs
     until stopped. Changing the idle limit from Settings waits for the cloud provider,
     where it matters for cost.

4. **A machine in the cloud.** The same two containers on a cloud VM, started by
   cloud-init. The app gets an app-safe copy of the `cloud-hosts.mts` launch, list and
   terminate calls; that script stays CLI-only. Provider credentials are kept like API
   keys, encrypted in the profile, and never reach the machine. The first provider is
   Scaleway (chosen 5 December 2026), whose launch code `cloud-hosts.mts` already has; AWS
   follows.
   - **Backstop without the account key.** `cloud-hosts.mts` deletes a Scaleway server from
     the server itself by writing the account's secret key onto it (`scalewayTtlSnippet`).
     Copse machines do not copy that. At its limits the machine halts itself, and the app
     deletes every machine it made past its end time, at launch and every 15 minutes while
     it runs, by the profile's tags. A halted Scaleway server still bills until it is
     deleted, so the machine's row and the quit notice say so, and the row names the
     machine to delete in Scaleway's console if this computer stays away.

   _As built:_ `scaleway-api.ts` makes the few Instance, Block and Marketplace calls over
   Scaleway's HTTP API, so the app needs no `scw`. `scaleway-machines.ts` makes a routed IP,
   a security group that drops everything inbound but ports 22 and 2222, and an Ubuntu VM
   whose cloud-init installs Docker, pins the VM host key Copse made, and runs a halt watcher.
   `sshd` reads keys only from `/etc/copse/admin_authorized_keys`, so root admits only the
   admin key Copse made, not the project's SSH keys Scaleway puts in `~/.ssh`; the cloud-init,
   which holds the host key, is deleted once the VM is up. The app then makes the same two
   containers over that admin login: `remote-docker.ts` runs each Docker call through `ssh`,
   and files and the image context now go to Docker as a tar on stdin (`machine-tar.ts`), so
   one path serves both. The gateway's SSH forward is published on the VM's port 2222 for
   turns.

   The secret key is kept like an API key (refused without a keyring), under the
   `copse-machines-` prefix, which the generic key IPC (read, write, lease) and custom model
   providers refuse. The project, zone and size sit with the machine records. Saving a new
   project or key asks natively, and the save is refused if the settings changed while asked.
   Starting asks natively, naming the project, size, zone, Scaleway's hourly price (the IP and
   volume bill on top), that Copse deletes it only while open, and that the row names the
   server for Scaleway's console; the start is pinned to that project, zone, size and key
   (`scaleway-consent.ts`) and refuses if any changed. Powering a stopped machine back on asks
   too.

   Every part (server, root volume, IP, security group) carries the machine's id, profile and
   end time as tags, and the record saves each part as it is made. A failed start deletes the
   VM, and deleting looks up the machine's tags as well as the record, so a server whose
   create answer was lost is still found. Deleting powers the VM off, deletes it, then its
   volumes, IP and security group. The sweep runs at launch, every 15 minutes and when
   Settings looks (not awaited there): it tears down Scaleway machines past their end time
   only after their threads are safely back (see R10). Step 3 leaves an ended Docker machine
   for the user to tear down, since its work stays on it and it costs nothing. The sweep also powers off
   a VM that halted itself (a guest halt is billed standby, "stopped in place"), deletes
   tagged servers past their end time, and deletes tagged volumes and IPs no record names
   whose server is gone. The quit notice and the row say a Scaleway machine bills while Copse
   is closed and name the server (`copse-m-<id>`) to delete in Scaleway's console.

   The record keeps the project and a digest of the key the machine was made with. Every later
   call on it uses that project; saving another project is refused while a Scaleway machine
   exists, but a new key for the same project can be saved (asked natively), so a leaked key
   can be rotated. A key other than the machine's own is trusted only once a GET of the
   machine's server succeeds under it, and then becomes the machine's key; until then a 401,
   403 or 404 is "cannot tell", never gone. When Tear down fails, the row offers "Forget this
   machine", which asks natively, naming the server, zone and project to delete in Scaleway's
   console, and removes only the record, SSH host and local files. With the Experimental switch
   off, a recorded Scaleway machine is still swept (records only, no tag searches) and the quit
   notice still shows; a failed start not yet cleaned up says on its row that it may still
   bill. No start survives a restart: the sweep marks a `starting`
   record that no start in this process is making `failed`, and deletes the parts of any failed
   start not yet cleaned up, by record and tags. The quit notice names such a start too.

   Tested against a fake Scaleway, and the Docker-over-SSH path against a real `sshd`; no run
   against Scaleway itself yet, which needs an account key in CI. Not verified there: that
   `poweroff` takes a server out of "stopped in place", and the Block API's tag filter.

5. **Exit gate.** An e2e on a Docker machine:
   1. Starts a turn whose scripted model call and tool call each wait on a hold.
   2. Kills the app during the model call, then restarts the worker container.
   3. Relaunches the app, releases the model hold, and kills the app again during the
      tool call.
   4. Relaunches once more and releases the tool hold.
   5. Finds one finished turn, one model call per step, one run of the tool, and no
      doubled entry in the thread.

   _As built:_ `tests/e2e/copse-machine-exit-gate.e2e.ts` starts a machine from the app and
   puts the project on it. The first hold is the turn's question before its command, not a
   model call: model calls are relayed to the app in e2e, so a turn whose model call was in
   flight when the app died ends there with "the app went away", and only a turn waiting on
   something of its own is cut off by the worker restart. "Killed" is the app, its own turn
   host and its SSH connection masters, as a dead battery would. What the gate found, now
   fixed:
   - A turn the machine let go of unfinished was not continued at all. `SshTurnHosts` now
     says when a followed turn comes back still running, and the app continues it as it
     would one a crash here cut off (`continueAfterHostLetGo`).
   - That continuation ran in the app, over SSH, so the next kill ended it. Main's machine
     turns can now be sent to a host (`ReviewedTurn.machine`): the host runs them as machine
     turns, under its own copy's turn tree and budget, with main's transcript line.
   - Which turn gets a continuation is decided on the laptop, not by the machine's copy:
     only a followed turn (a turn the app sent and saw through to its end gets none, as
     the app was there all along), one the user did not stop (that is settled as
     stopped), whose copy came back, that is not itself a continuation (the laptop's note,
     `ssh-host-turn.json`, says `continues`), and within its four hours and token budget.
     The continuation goes on from that turn's start and spend, is charged to main's
     ledger for the thread as well as the host's, reads its history once the host's copy
     is here, and is left for the user when the host does not take it. A let-go before
     the launch's resume pass is kept for it, and that pass sends an SSH thread's
     continuation to its host too, but leaves any thread a follow brought back in this
     run, continued or not. A Stop pressed while the machine is out of reach is kept in
     the note (`stopped`), so a relaunch sends it and gives no continuation.
   - The worker on a restarted machine could not start for a minute: its last lock named a
     pid that a new process took at once. The lock now names the holder's start time too,
     and a lock whose holder exited (a zombie included) is taken over at once.
   - The single-argument machine IPC calls (stop, resume, refusals, teardown, start) failed
     validation; they now parse by position.

   Passes four runs in four against Docker here.

### R9. Other shells as clients

_Unlocks:_ a lighter desktop shell or a browser tab, with nothing to port in the runtime.
_Owner:_ `client-server-split.md` steps 2 to 4 and `tauri-servo-migration.md`.

Once every turn lives in a worker, the app's main process is a client plus window chrome. A
Tauri or browser shell implements the same client and nothing else.

The first other shell is a browser tab. It is already a client: the paired browser's shared
chat (`/remote/`, `docs/remote-client-capabilities.md`) runs the desktop renderer's chat
over HTTPS. What it is not yet is a client of the worker. Its state is published by the
desktop's own renderer, so it stops when Copse quits, while the companion page beside it
keeps working from the turn host since R7. R9 moves the shared chat onto the worker:

1. **The host publishes the shared chat.** With the app quit and the phone kept connected
   (R7's switch), the turn host answers `/api/remote/state` and `/api/remote/read` itself,
   from its own stores, in the `RemoteState` shape the renderer publishes: the project and
   thread list, and the transcripts of the chats a page is watching. It stays a read-only
   snapshot, as now: the tab never runs a dispatcher or writes the runtime's transcript.
   Sending, queueing, stopping, answering and approving from the shared chat use R7's host
   phone path, so a turn started from the tab is a host turn like any other. That path
   keeps every check the app's makes, including the reviewed-plan check: a message sent
   against a plan revision that is no longer the thread's is refused with the app's words
   (`admitReviewedMobilePlan`), when it arrives and again when it starts to run. Only the
   profile's own local host serves the tab; an SSH (R3) or Copse machine (R8) worker never
   serves a browser, so keys still reach another machine only as R3 decided.
   `docs/remote-client-capabilities.md` stops calling the shared chat unavailable after a
   quit, and says when the host serves it.
2. **New chats and images from the tab.** R7 left these to the desktop. The host starts a
   new thread in an existing project for the tab's first message, and takes the one
   validated image the companion already accepts. R7's native dialog for the switch spoke of
   paired phones reading threads, sending messages that run turns and approving commands.
   It now names paired browsers too, and says a message can start a new thread with its own
   worktree and branch. Consent already given stands: it covers turns that run and commands
   that are approved, which can make branches and worktrees already.
   _As built:_ new chats and images come from the companion page, on a phone or in a
   browser; the `/remote/` tab still sends text to an existing thread. A message with no
   thread makes one (titled from the message, with the default model) through the thread
   store, as the app's phone path does, and only when the host can run that model. Its
   checkout from `prepareThreadCheckout` (`automatic`) is ready before the sender hears it
   was sent, and a failed checkout is told to the sender, who keeps the draft, and leaves
   no thread. An existing blank thread gets its checkout once the host holds it; if that
   fails, the message is kept and the turn shows as failed. At most three new chats run at once. The image goes into
   the turn's content and the stored message.
3. **The desktop shell's allowlist comes from the API manifest.** `scripts/build-tauri.mts`
   builds the Tauri sidecar's WebSocket bridge allowlist (a loopback socket with a
   per-launch token, used by the whole desktop renderer) from
   `schemas/api-protocol.manifest.json` plus a short list of reviewed preload channels kept
   beside it, not from a regular expression over the preload sources
   (`client-server-split.md` step 3). The paired browser's transport is separate and does
   not change: `/api/remote/*` and `/api/action` keep their reviewed server-side lists
   (`REMOTE_READ_CHANNELS`, `REMOTE_SETTING_KEYS`, `MOBILE_WRITE_DISPATCH`).
   `docs/remote-client-capabilities.json` classifies channels and grants no transport
   anything; a list built from it may only narrow those.
   _As built:_ `scripts/lib/shell-channels.mts` takes the manifest's invoke and send channels
   plus its own reviewed `SHELL_PLUMBING`, the few preload channels outside `ApiClient` the
   renderer still calls. The regular expression now lives only in a test that checks the two
   still match the main window's preload, less the e2e bridge. Test and protected-prompt
   channels are closed. Nothing is read from the capabilities file.
4. **Exit gate.** With Copse quit, an ordinary browser paired to it opens `/remote/`, opens
   an existing chat and starts a new one, sends a message, approves the command it asks to
   run, and sees the answer. Copse, launched again, shows both chats with each message once.
   With Copse still quit, a message carrying a review of a plan the thread no longer has is
   refused as the app refuses it (a revision that moved on is checked by
   `tests/e2e/mobile-controls.e2e.ts` with the app open, through the same check), and a read-only device and a revoked device are refused, as
   `tests/e2e/paired-browser-chat.e2e.ts` checks with the app open.
   _As built:_ the third case of `tests/e2e/turn-host-mobile.e2e.ts`. It drives the shared
   chat's own HTTP surface with the paired browser's credentials: `/remote/index.html` and
   the script it pins, the scoped `/api/remote/state` and `threads:load-messages` read, then
   a new chat and its approval through `/api/action`, with the companion page's new-chat
   payload (`/remote/` itself sends only to an existing thread). No browser runs the page's
   scripts. Still closed, it sends against a plan revision the thread no longer has and gets
   the app's refusal, and a read-only device (403 on actions and transcript reads) and a
   revoked token (401) are refused. Relaunched, each chat shows each user message and each
   reply once.

Left for later, and not needed for R10: the `ShellHost` interface and a Tauri shell that is a
client of the worker rather than all of main under a shim, which is R11, and splitting the
repository (`client-server-split.md` step 4), which is the user's call.

### R10. Moving a live thread between workers

_Unlocks:_ hand a thread from the laptop to a cloud worker and back. _Owner:_
`cross-device-harness-offload.md` O6.

A lease transition at a turn boundary, with the thread's files copied before the new holder
takes the lease.

Steps (planned 5 December 2026):

The first hand-off is a thread of a project on this computer, moved to a Copse machine (R8)
and back. Everything a placed thread does there is R3's SSH turn path; what is new is that
one thread, not its whole project, lives on the other machine for a while, and that its
transcript and its checkout both travel with it. Moving between two machines is a move back
followed by a move out.

Rules every step keeps:

- **Which threads can move.** Only a thread of a local project that has its own worktree
  (`meta.worktree`). A thread on the project's shared folder is refused, because other
  threads and the user keep editing that folder while it is away. Also refused: a thread
  bound to an external ACP session (`acp-session.json`, `acp-agent-config/`), to a cloud
  agent (`remoteAgentLink`, `cursorAgentIds`) or to an imported session
  (`importedSession`), since those sessions do not travel with the history; a thread with a
  container run; a side chat; and an automation's thread.
- **A placed thread never runs here.** While a thread is placed on a machine, nothing on this
  computer starts a turn for it or appends to its history, as `cross-device-harness-offload.md`
  decision 2 asks of a process that does not hold the thread. The placement is checked at
  the one place every turn starts and at the history append, and each of these entry points
  sends to the machine or refuses rather than running here: the restart resume of an
  interrupted turn; background-completion, ACP and change-acceptance wakes; phone and
  delegated prompts; automations; code-block runs; R3's launch wait for a turn left on the
  host; and the queue's next prompt. A prompt typed here while the thread is placed is a
  prompt for the machine, sent as an SSH turn, never run locally. "No turn running or
  queued" at a boundary includes pending wakes and queued prompts.
- **What the laptop keeps owning.** The machine's copy of meta never replaces R3's
  laptop-owned fields (`LAPTOP_META_FIELDS` in `ssh-worker-seed.ts`), nor `status`, `todos`,
  `workingBrief`, `gitBranch` and `videos` (the #4325 lesson: the laptop sets them from its
  own turn state and checkout). Laptop paths in meta (`worktree.path`, `videos[].path`) mean
  nothing on the machine: turns there are rooted at the checkout folder the placement
  names, and those fields come back unchanged. Counts the machine reports may only raise
  the laptop's, as R3's mirror already does.
- **What the laptop takes back.** `events.jsonl`, `messages/`, `blobs/`, `subagents/` and
  `plans/` come back through `catchUpFromHost`: only appends past the last sync, a fork
  refused, under R3's size cap. `agent-history.json` comes back as model context, parsed
  with its schema, with the same trust as the transcript that a turn on the machine wrote;
  it is never a source of approvals. Remembered grants, auto-run sandbox commands and the
  thread's execution mode come from this computer's settings and laptop-owned meta only,
  so a returned thread's next local turn runs with the permissions it had before it left.
  Nothing else in the machine's store is read. Decided in review: when a thread leaves a
  machine (brought back, let go of, or its machine going away, and any copy back after that),
  its history keeps only user, assistant and tool messages with their own fields;
  `provider_state`, `system` and `developer` entries, unknown entries and unknown fields are
  dropped (`machine-history.ts`). The text of the messages kept is the machine's own. SSH
  hosts keep R3's trust rule for now.
- **Consent.** The first move of a thread to a given machine asks natively, naming the
  machine and saying that the thread's transcript and code, including uncommitted changes,
  will be copied there. The answer is remembered for that machine until it is torn down.
  Starting the machine is not that consent, and the renderer alone cannot give it.

1. **Placement and the lease transition.** A thread gets a placement: this computer, or a
   machine and the folder its checkout is in there, with a phase (`moving out`, `placed`,
   `coming back`). Moving is allowed only at a turn boundary: no turn running or queued,
   no pending wake, here or on the host, and no question or approval waiting. The move
   takes the thread's writer lease here, copies the thread's files into the machine's store
   (R3's seed, for one thread), and only then records the placement and lets the lease go;
   the machine's worker takes the writer lease there and is the writer from then on, and
   the laptop keeps R3's mirror. A move that fails part way leaves the thread where it was:
   the placement is written last, and a partial copy on the machine is removed.

   Moving back records `coming back`, waits for a boundary on the machine, then takes the
   thread's writer lease on the machine with a higher epoch. That fence is how the machine
   refuses a late write: a turn that outlived the move still holds the old epoch, and its
   next append or turn advance is refused by the lease check, not merely by the copy being
   gone. The laptop then takes the machine's copy if it is ahead (`catchUpFromHost`, under
   the rules above), brings the checkout back (step 2), clears the placement, and only then
   removes the machine's copy. A crash at any point before the placement is cleared leaves
   the thread `coming back`; on restart the move back runs again from the start, and every
   part of it is idempotent. Nothing here runs the thread until the placement is cleared.

   _As built:_ `ssh-worker/thread-placements.ts` keeps placements in the profile's
   `threadPlacements` store, each with a phase (`placed` or `coming-back`), and
   `sshTurnPlaceOf` answers where a thread's turns run: its SSH project's host, or the
   machine it was placed on, as a project rooted at the thread's folder there
   (`profile/checkouts/<project>/<thread>`). `ssh-worker/thread-hand-off.ts` moves a thread
   only to a Copse machine and only one thread of a project per machine, since the worker
   there sees one folder per project.
   - **Which threads move.** `whyThreadCannotMove` refuses a missing thread, one without its
     own worktree, a side chat, an automation's thread, one with an ACP session
     (`acp-session.json`, `acp-agent-config/`), `remoteAgentLink`, `cursorAgentIds` or
     `importedSession`, one with a container run, and one with queued prompts.
   - **Turn boundary.** "Busy" is a running or followed turn, a turn on an SSH host, a
     container run, a background command armed to wake the thread, or accepted changes
     waiting to wake it. The move holds the thread's writer lease here while it copies, and
     something that became due during the copy wins.
   - **Out.** A move out is not recorded as a phase: the placement is written last, so a
     crash before it leaves the thread here. A partial copy is removed. A folder an earlier
     placement left files in is moved aside (`<folder>.left-<time>`), never reused.
   - **Never here.** `AgentDispatcher` refuses, through `placedElsewhere`, every turn
     (`dispatch`, `dispatchScheduled`, `dispatchProtectedWorktree`), cancels every machine
     wake or continuation (`dispatchMachine`), and refuses `withExclusiveHistory` edits for
     a thread with a placement in either phase, whichever path asked and whether or not
     `turnsRunInHost` is on. A prompt typed here goes to the machine as an SSH turn; the
     restart resume sends a placed thread's continuation to its machine; R3's launch wait
     and `hostMayReleaseAgent` use `sshTurnPlaceOf`, and the launch wait reaches a machine
     no project connects to. A thread `coming-back` runs nowhere. Differs from the plan:
     the store's own history append is not guarded, because R3's copy back writes through it.
   - **What comes back.** R3's copy back keeps `LAPTOP_META_FIELDS`, and for a thread of a
     local project also `interruptedTurnAt`, `updatedAt`, `todos`, `workingBrief`,
     `gitBranch` and `videos`. `status` is this computer's: the machine may only end a turn
     this computer started (`running` to `idle` or `error`), never start one. The spine
     lands last, after `messages/`, `blobs/` and meta, so a copy back cut short is taken
     again. A placed or returned thread is marked (`history-from-machine.json` beside it):
     its provider history is not main's own, so the restart resume always asks a person
     before continuing it, until a person has rechecked it once it is back.
   - **Back.** Records `coming-back`, then fences the machine's copy with a higher
     writer-lease epoch owned by `copse-hand-off:<thread>` (refused while a turn holds it,
     which leaves the thread `placed`), copies back, settles a turn left `running`, then
     removes the machine's copy only if its events are still those taken, gives up the
     fence, and only then forgets the placement. Differs from the plan: the machine's copy
     is removed before the placement is cleared, so the removal can check it is the copy
     taken; a crash between the two re-runs as a no-op copy back. A crash anywhere before
     the placement is cleared leaves `coming-back`, which the next launch runs again from
     the start. Bringing back says when the machine's checkout folder still holds files.
   - **One hand at a time.** Every move, move back and let-go of a thread, whoever starts
     it (the menu, the launch's resume, Tear down, the sweep), runs through one queue per
     thread (`oneHandAtATime`), and each reads the placement afresh when its turn comes; a
     machine going away runs a thread's move back and the let-go after it as one hand. So a
     second bring-back finds the thread here and does nothing. `handOffInFlight` tells the
     placements list, which the menu greys by. Each hand's start and end is pushed to the
     window (`copse-machines:threads-changed`), so one main starts on its own (the launch's
     resume, the sweep) shows without the window having to look again.
   - **What runs there.** Once the machine is reached, and before anything is copied, the
     move asks the machine's worker whether it could run the thread's turns
     (`SshTurnHosts.turnCannotRun`, the check each SSH turn makes): its model or the
     default (a ChatGPT plan or a plugin's model), a coding agent the machine cannot host,
     or a plugin runtime that is on each refuse the move, saying why. After the move,
     the model or plugins can still change: each turn of a placed thread asks the same,
     and one the machine's worker cannot run is refused, saying why and to pick another
     model or bring the thread back, never told the machine could not be reached. The
     input bar does not grey such a model for a placed thread yet. A stale copy a move
     that did not finish left on the machine is removed before the seed.
   - **Moving again after a let-go.** A let-go leaves the thread's copy on the machine,
     with what it did since its last copy back (`threadsLeftOnMachines`), so a later move
     of the thread to that same machine is refused, saying to move it to another machine;
     moving it there would replace that copy. The record goes when the machine goes away.
   - **A machine going away.** Explicit Tear down brings the machine's threads back first
     and can let go of the rest after confirmation. Automatic expiry never lets go. It
     tries hand-back again after a late reopen and retains the Scaleway server and its
     resources if work was not recovered. This also applies to servers and disks found
     only by their tags. An already halted server can be powered off without
     deleting its disks; retained storage and IPs may still incur charges. "Let go"
     (`copse-machines:let-thread-go`, asked natively) forgets a placement without reaching
     the machine, keeping this computer's copy up to its last copy back. Deleting a thread
     forgets its placement. Each thread is told what became of it: the notice is kept in
     `threadHandOffNotices` until the window takes it (`copse-machines:take-thread-notices`)
     and shows it, and shows as a system notification too.
   - **Before the end time.** The sweep (at launch, when Settings looks, and every 15
     minutes) brings a running machine's threads back once it is within
     `BRING_BACK_BEFORE_END_MS` (30 minutes) of its end time, longer than the time between
     sweeps, so one falls in it while Copse is open; each thread is told whether it came
     back. One that cannot (a turn still holds it there) stays placed and is told to come
     back before then, once for each machine and end time however many sweeps try again;
     the same words not yet shown for a thread are not kept or told twice. Differs from the plan: the watchdog itself brings nothing back, and
     nothing is brought back while Copse is closed. A Docker machine past its end time
     keeps the thread placed, offering only let-go; an expired Scaleway machine with
     unrecovered work keeps that work and its placement. With the Experimental switch
     off, the sweep still runs over the records while any thread is placed, so a thread on
     a Docker machine comes back before its end time too.
   - **IPC.** In `createCopseMachinesHandlers`: `copse-machines:move-thread` (behind the
     machines switch), `:bring-thread-back`, `:let-thread-go`, `:thread-placements` and
     `:take-thread-notices` (all work with the switch off, so a thread is never stranded).
     The per-machine consent to move is asked there too (step 3).

2. **The checkout travels.** The machine has no clone, and its egress may not reach the
   repository. Moving out carries the thread's worktree in as a git bundle, the container
   run's carry-in: the branch, its commits, and a snapshot commit of uncommitted changes,
   unpacked into a checkout of the thread's own on the machine. Here, the move parks the
   worktree's uncommitted changes under `refs/copse/parked/<thread id>` and leaves the
   worktree clean at the branch head, so the change lives in one place while the thread is
   away and cannot arrive twice.

   Moving back carries out the machine's commits as a bundle under `refs/copse/runs/<id>`
   and adopts them onto the thread's branch (`adoptCarryOut`, which needs the clean
   worktree the move left), then restores the machine's uncommitted state. That state
   travels as a snapshot commit in the same bundle, never as loose files, and is applied
   through git only after these checks: every path stays inside the checkout, nothing
   under `.git/`, no symlink or submodule added or changed, and the snapshot's diff under a
   size cap (the mirror's 256 MB). A snapshot that fails a check, or does not apply
   cleanly, is left under its ref and the parked ref is kept; the thread says so. Once the
   restore succeeds the parked ref is dropped. A carry-out that cannot be adopted (the
   branch moved here meanwhile) keeps the ref and says so, rather than merging.

   _As built:_ `ssh-worker/thread-checkout-carry.ts`, run from `thread-hand-off.ts`.
   - **Out.** The folder is the thread's own worktree (its validated `meta.worktree`). The
     move bundles the branch with a snapshot commit of what is uncommitted and unpacks it
     there with the machine's git into `checkouts/<project>/<thread>`, branch at the base
     and the snapshot's files uncommitted. Refused before anything changes: a detached
     checkout, an untracked repository inside the worktree (a snapshot keeps only its
     commit), and a bundle over 256 MB. The move then copies the history, checks nothing
     became due here, and parks as its last step before recording the placement: it checks
     the worktree is still what went (same branch, HEAD and snapshot tree), never parks
     over an earlier park, and a park that fails part way puts the changes back. The
     writer lease here is held throughout, so no turn here runs in the parked worktree. A
     placement that cannot be recorded unparks; a failed move removes the history and
     checkout there. The placement keeps what went (`checkout`).
   - **Back.** After the history comes back, the machine bundles a snapshot commit of what
     it left uncommitted on top of its HEAD, with only the history past the base. Here it
     is always fetched first, under `refs/copse/runs/<thread>` and `-uncommitted`. It is
     laid into the worktree only when the worktree is still parked (on its branch, at the
     base, clean), the machine's branch follows on from the base, and the change from the
     base passes the plan's checks plus three: no file on the workspace-integrity guard
     list or the mandatory write denies (`.claude/settings.json`, `.copse/hooks.json`,
     `.envrc`, mise, `.vscode/`, `.gitmodules` and the rest, case ignored), no
     `.gitattributes`, and no added file over one git ignores here (a `.env`). Then the
     worktree takes the machine's tree, the branch moves by compare-and-swap from the base,
     the index follows, and the parked ref is dropped, all with every content filter in
     this computer's Git configuration turned off (Git LFS's included), so no filter
     program runs on the machine's files. Otherwise the machine's work goes on the branch
     `copse-from-machine/<thread>` (its commits, then one commit of what it left
     uncommitted), the parked changes go back into the worktree when it is still as
     parked (else they stay under their ref), and the thread comes back anyway, saying
     where each is; a move back run again reuses that branch when it already holds the
     same work. A content filter whose name cannot be turned off on the command line (one
     with a space) keeps the machine's work aside the same way. The branch's
     compare-and-swap is rolled back only while the branch is still at the base: one
     another move back moved is left alone (the per-thread queue in step 1 keeps two from
     running at once in the first place). Bringing back reports the commits and changed
     paths that came in, each path quoted with anything but plain text escaped. The
     placement records that the checkout came back before the machine's copy is removed,
     so a move back run again does not take it twice; a worktree that already holds
     exactly the machine's work is also taken as adopted. Taking the thread back removes
     its checkout there.
   - **Let go.** Letting go of a machine, here or when it goes away, unparks the changes,
     or says where they are kept. At launch, a park with no placement (the app stopped
     between parking and recording) goes back into its worktree when that is still as
     parked, else it is logged and kept. Deleting a placed thread logs where its parked
     changes are kept.
   - **Consent.** Built with this step as a native ask on every move; step 3 replaced it
     with the plan's rule, asked the first time a thread moves to each machine and
     remembered (see step 3's _As built_).
   - **Not done.** Staged changes come back unstaged (the snapshot carries one tree). The
     bundle travels as one base64 string, which the 256 MB cap keeps inside Node's
     string limit; streaming it is left for later.

3. **Turns follow the thread.** A placed thread's turns go to its machine as SSH turns
   rooted at its checkout there, with R3's inference relay, the machine's key switch, and
   approvals as for any SSH host. Behind Experimental, the thread's menu offers "Move to
   machine…" (listing running machines with more than an hour left before their end time)
   and "Bring back to this computer". The thread row and the composer say where the turn
   will run.

   A machine that is going away brings its threads back first, while Copse is open: Tear
   down asks to bring them back, and the lifetime sweep (when Settings looks, and every 15
   minutes) brings placed threads back as the machine nears its end time. The machine's
   watchdog runs without the laptop, so its idle and lifetime stops bring nothing back: a
   thread on a machine it stopped stays placed, with its history in the laptop's mirror up
   to the last copy back. When the machine cannot be reached (stopped and `resume`
   refused past its end time, a Scaleway VM deleted, a container removed outside Copse),
   the thread offers "Let go of the machine": it forgets the placement, keeps the laptop's
   mirror as the thread's history, takes the parked ref back into the worktree, and says
   what stayed behind: the machine's turns since the last copy back, and its commits and
   uncommitted changes since the move out. A thread whose machine is merely stopped stays
   placed and offers resuming the machine as well as letting go.

   _As built:_ `renderer/views/thread-machine-placement.ts` keeps the placements and the
   machines switch for the sidebar and the composer, read again on focus, on a settings
   change and after each move. Each placement says whether it is coming back and the
   machine's recorded state (null once Copse has no such machine).
   - **Consent.** `copse-machines:move-thread` asks natively the first time a thread moves
     to each machine (`moveConsentPrompt`): it names the machine (a cloud server in the
     user's Scaleway account and its zone, or a Docker container here) and says the
     thread's branch, uncommitted changes and history are copied there. Yes is kept under
     `copseMachineMoveConsents` by the machine's host and creation time; tearing it down
     drops it, and a machine gone otherwise drops out at the next ask. Everything that can
     refuse (switch, background turns, local project, machine running with more than an
     hour left, `whyNotMoveThread`) is checked before the ask.
   - **Menu.** "Move to machine…" is offered for a thread of the active local project with
     machines on, greyed with the reason `whyThreadCannotMove` (now in
     `shared/thread-movable.ts`, so main and the menu share it) gives from the window's copy
     of the thread, or while its turn runs; main still checks agent sessions and container
     runs the window cannot see. Its sub-menu lists running machines with more than an
     hour left (one already holding a thread of the project greyed), and says so when there
     are none, or when background turns are off (`threadsMove` in the view). A placed
     thread, of any project and with machines off too, offers "Bring back to this
     computer", "Start the machine" when its machine is stopped, and "Let go of the
     machine…" when the machine is gone, not running, or a bring-back this session could
     not reach it. A move or bring-back keeps its progress toast up to 15 minutes and
     adds main's notice to the result. While a move, bring-back or let-go of the thread
     runs, from this menu or in main (the placements' `handing`), its entries are greyed
     "Moving…". A read of the placements asked for while one is under way (a hand that
     ended meanwhile) runs once more after it, so the menu never stays "Moving…".
   - **Models.** The move is greyed, and refused in main before the user is asked, for a
     thread whose model (its own, or the default) only this computer runs: a ChatGPT
     plan's, a plugin's, or a remote agent (`whyModelCannotMove`). Main asks the reached
     machine's worker about the rest (a coding agent it cannot host, a plugin runtime that
     is on) before anything is copied.
   - **Notices.** The window takes the notices main kept for threads
     (`copse-machines:take-thread-notices`) whenever it reads the placements (at start,
     on focus, after each move) and after Tear down in Settings, and shows each once as a
     toast naming the thread: where the machine's work went (`copse-from-machine/<t>`),
     where parked changes are kept (`refs/copse/parked/<t>`), and what stayed in the
     machine's folder. With the window in front, main tells it to look now instead of
     raising a system notification, so a notice shows once.
   - **Where it runs.** A placed thread's row has a "Machine" badge and the composer a "Runs
     on a Copse machine" chip; a thread coming back shows "Coming back" in both. Both use
     `.ui-badge`, with the explanation in `aria-label` and a tooltip; the chip gives way
     with an ellipsis in a compact footer. `tests/e2e/thread-machine-placement.e2e.ts`
     seeds placements and screenshots the badge, the chip (also compact) and the menus.
   - Tear down no longer brings threads back from the renderer first: main does it after
     the native ask (step 1).

4. **Exit gate.** On a Docker machine (`COPSE_MACHINE_E2E`): a local thread with a commit
   and an uncommitted change moves to the machine; a turn there makes a commit; the thread
   comes back. Here, the transcript has every message once, the branch has the machine's
   commit, and the uncommitted change is there once. A move while a turn runs is refused,
   and moving back twice does nothing the second time. Also:
   - the app killed during a turn on a placed thread restarts without running that turn
     here, and the turn's result reaches the thread from the machine;
   - tearing down a machine that holds a thread brings the thread back first, and a
     container removed outside Copse leaves the thread offering "Let go", which restores
     the parked change;
   - the app killed part way through moving back finishes the move back on restart, with
     the transcript and branch as in the main case.

   _As built:_ `tests/e2e/thread-hand-off-exit-gate.e2e.ts`, the second step of the
   copse-machines workflow's exit-gate job, with `COPSE_MACHINE_E2E` set so a runner without
   Docker fails it rather than skipping (the machine and kill helpers it shares with R8's
   gate are in `tests/e2e/helpers/copse-machine.ts`). One thread, in its own worktree, goes
   through the cases in order:
   - **Main case.** A move asked for while its first turn here waits on a command approval
     is refused. It moves and comes back from its sidebar menu; a bring-back while the
     machine's turn waits is refused too, and a second bring-back returns `ok`. Before the
     bring-back the folder here is still as it was set aside; after it, the machine's copy
     of the history and its checkout are gone. Each message once is checked after a
     relaunch, in `events.jsonl` (no message id repeats) and in the painted transcript
     (every prompt, reply and command card).
   - **Killed during a turn there.** The app, its turn host and SSH masters are killed
     while the machine's command runs; after the relaunch the command finishes there once,
     its answer reaches the thread, and nothing of it ran here.
   - **Move back cut short.** The machine's checkout is made unreadable, so the move back
     stops after the history came back and before the checkout did, leaving the thread
     `coming-back`; the app is killed there. The relaunch finishes the move back. Differs
     from the plan: the stop is a failed step, not a kill at an arbitrary point, so it
     exercises the state a crash there leaves rather than the crash itself.
   - **Teardown.** Tearing the machine down in Settings brings the placed thread back,
     and the window's note says where the machine's work went.
   - **Removed outside Copse.** On a second machine whose containers are removed with
     `docker rm`, bringing the thread back from its menu cannot reach the machine (an error
     the window shows), so the menu offers "Let go of the machine…" (step 3), which asks
     natively and puts back the change set aside here (step 2's unpark on letting go); the
     next app run finds the thread here.

   The cases share the machine in turn, so a case that fails removes the machines in its
   `afterEach`: none outlives a run stopped before the `after` hook. A result read from the
   window comes back as JSON, since WebDriver reads a returned object with an `error` key as
   its own error. Getting the gate to pass found two faults outside the hand-off: an SSH
   master outlives the app, and a relaunched app's socket forward to the worker was answered
   "already there" without binding (now cancelled first, in `OpenSshTransport`); and a move
   back main ran on its own did not reach the window until it was focused again (now the
   `copse-machines:threads-changed` event).

### R11. A desktop shell as a client of the worker

_Unlocks:_ a desktop window that is not Electron and never owns a turn: quitting or killing it
is a detach. _Owner:_ `desktop-shell-client.md`.

The Tauri prototype runs all of main under a shim, so it runs turns itself whenever the host
is off or cannot take one, and its native dialogs are stubs. Here its Node side becomes main
in a client-only mode: every turn goes to the profile's turn host, a turn the host refuses is
refused in the window rather than run there, and the background task supervisor moves into
the host. Windows, menus, notifications, file pickers, deep links and native confirmations
come from the Rust shell over its stdio line. Confirmations stay native: only the sidecar can
ask for one and only the OS dialog can answer it, so a page in the webview cannot grant
itself "Send my keys" or a while-closed switch. SSH hosts and Copse machines are reached as the
app reaches them. The shell draws with Tauri's system webview (the user's
choice); the CI budget, refusing turns the host cannot run yet, and a developer-only build are
the plan's defaults.

Steps:

1. **Client-only main.** The shim's message box fails closed (today it answers the approve
   button of three dialogs). A `clientOnly` mode of main never runs a turn in the client, has
   no quit hand-off or continuation, and detaches on quit. The host's hello says whether it
   has the agent's browser tool. _Exit gate:_ unit tests that the router never places a turn
   in the client; an Electron e2e in this mode runs a host turn, shows a refusal, quits
   mid-turn and finds the turn finished once.
2. **Background tasks in the host.** The task supervisor moves into the host, and clients
   read and cancel through the line. This also clears `local-turn-worker.md` H6's last
   blocker. _Exit gate:_ `foreground-shell-yield` passes with the host on, and a background
   command from a host turn wakes its thread once across an app kill.
3. **One client per profile, and a host without Electron.** The shell holds the profile lock
   Electron and the host read, reports the build's version, and starts a plain-Node host
   bundle. _Exit gate:_ the headless sidecar starts the host and runs a turn; an Electron app
   on the same profile attaches to that host and is refused as a second client.
4. **Native pieces in the shell.** The `ShellHost` interface, and a versioned shell line with
   confirm, pickers, notifications, menu, theme, trash and deep links; the webview gets no
   Tauri permissions. _Exit gate:_ every native call fails closed without a shell; a scripted
   shell stand-in shows a while-closed switch saved only on the approve button and never by a
   WebSocket frame.
5. **The windowed shell, driven.** WebDriver for the shell's webview, a Linux CI job under
   Xvfb, and what the shell lacks hidden or explained. _Exit gate:_ a wdio spec in the shell
   sends a message, answers an approval and sees the reply.
6. **Exit gate.** `tests/e2e/shell-client-reattach.e2e.ts`: the shell starts a turn held in
   the host, is killed, is relaunched and reattaches, and the turn finishes once, with one
   prompt, one reply, no Retry card and no turn run by the shell.

## Dependencies at a glance

```text
 R1 local host ──► R2 protocol ──┬─► R3 SSH worker ──┬─► R8 cloud worker ──► R10 hand-off
                                 │                   └─► R4 ACP in worker (on SSH)
                                 ├─► R4 ACP in worker (local)
                                 ├─► R5 container attach
                                 ├─► R6 automations ──► R8
                                 ├─► R7 phone
                                 └─► R9 other shells ──► R11 desktop shell client
```

After R2, R3 to R7 do not depend on each other, except that R4's SSH half needs R3, so they
can be picked in whatever order matters most. The recommended order above puts the laptop
closing (R3) first, because it is the clearest "run anywhere" win.

## Original sequencing and product decisions

1. **Thread files for a remote worker live on that machine,** with a read-only mirror on the
   laptop (R3).
2. **Keys stay on the laptop unless the user opts a host in** to holding a key for its turns
   (R3, R8). Decided 27 November 2026. On 29 November 2026 that became a per-host switch,
   off by default, that lends the host the laptop's own keys; a long-lived key made for
   that host alone is the advanced, safer option, and wins when saved. No provider offers a
   short-lived key to mint.
3. **Order after R2.** Recommended: R3 (SSH), then R4, R5, R6, R7, then R8.

## Product areas

| Area                  | Today                                       | After                                     | Phase |
| --------------------- | ------------------------------------------- | ----------------------------------------- | ----- |
| Local threads         | Survive a confirmed quit; a crash cuts them | Survive quit, crash and update            | R1    |
| SSH workspaces        | Loop on the laptop; laptop must stay open   | Laptop can close                          | R3    |
| External ACP agents   | Children of the app; end on quit            | Hosted by the worker, locally or on SSH   | R4    |
| Container runs        | Survive quit; no live attach                | Attach, steer, switch attended/unattended | R5    |
| Automations           | Need the app open                           | Fire with the app closed                  | R6    |
| Phone and web         | Need the app running                        | Need only the machine running             | R7    |
| Cloud workspaces      | Not built                                   | A worker on a provisioned machine         | R8    |
| Other shells          | Prototype runs all of main under a shim     | Client of the worker only                 | R9    |
| Desktop shell         | Prototype runs turns itself under a shim    | A client of the turn host only            | R11   |
| Provider cloud agents | Provider runs the loop                      | Unchanged                                 | —     |
