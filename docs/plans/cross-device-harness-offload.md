# Offloading the harness to another device

**Status: Proposed (partly overtaken).** [`thread-in-container.md`](thread-in-container.md)
landed the loop-in-guest half of this while it was open: O0, O3 and O4 below are delivered for
a disposable local container. What remains unbuilt, and is what this plan now exists for, is
ownership — the lease in O1 and the attach/detach in O2, which that plan parks as its T2.
The order of the remaining work is in [`harness-worker-roadmap.md`](harness-worker-roadmap.md).
This plan answers one question the
package extraction made worth asking: now that the agent runtime no longer needs Electron,
what stops it running on a different machine from the window that started it?

The target scenario, stated plainly: the desktop stays in charge, a second machine runs the
harness, and **closing the laptop does not end the run**. On a trusted host that run may be
unattended — Guarded YOLO for what the harm gate allows, deferral for what it does not.

## Why this plan exists

Every existing remoting plan stops short of this on purpose, and each stops at a different
place:

- [`ssh-remote-repo.md`](ssh-remote-repo.md) moved the **tools**. File tree, file tools,
  shell, terminal, git and search all operate on the remote host while "the LLM loop,
  approvals, thread store, and UI stay local". It explicitly rejected a remote server
  component for v1, which is exactly what forecloses detachment.
- [`acp-over-ssh.md`](acp-over-ssh.md) puts _an_ agent loop on the remote host, but it is an
  external vendor agent and Copse remains the client. Dropping the SSH connection kills the
  remote process group by design.
- [`copse-cloud-workspaces.md`](copse-cloud-workspaces.md) names the end state (C7, a
  detached worker) and correctly refuses to call a provisioned container "device
  independence" without it.
- [`mobile-web-experience.md`](mobile-web-experience.md) declares device independence a
  non-goal: "The laptop must be awake with Copse running; when it sleeps, the page dies."
- [`remote-agents.md`](../remote-agents.md) is the only shipped path where the laptop can
  close — because the run belongs to Cursor or Anthropic, not to Copse. Right shape, wrong
  owner.
- [`thread-in-container.md`](thread-in-container.md) is the one that **did** move Copse's own
  loop off the desktop, into a hardened local container, unattended and with zero prompts. It
  is the executable slice of this argument and it landed first. What it does not do is let the
  desktop attach: the run is fire-and-collect.

So the capability has been consistently deferred rather than designed. What changed is that
the reason for deferring it — "the runtime is welded to the app" — is no longer true.

## What the extraction actually bought

This is not aspiration; it is measurable on `main` today.

| Fact                                                  | Evidence                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The agent runtime does not need Electron              | 30 of 517 non-test files in `src/main` name `electron`, 13 of those for types only, so 17 import it at runtime — and none are on the agent, tool, hook, sandbox or thread-store path. [`library-splits.md`](library-splits.md) and [`client-server-split.md`](client-server-split.md) count the same 30 |
| A headless host already runs the _whole product loop_ | `src/main/services/headless-agent-host.ts` builds the real registry, skills, MCP, hooks, supervisor and permission policy from an explicit profile, with no renderer and no IPC                                                                                                                         |
| That claim is enforced, not asserted                  | `scripts/verify-agent-path-import.mts` bundles the registry, system prompt and headless host for plain Node and constructs them with `electron` poisoned; `scripts/module-boundaries.test.ts` holds `packages ↛ src`                                                                                    |
| The main process already runs as plain Node           | The Tauri sidecar (`src/sidecar/`) runs `src/main/index.ts` byte-identical against an `electron` shim, with IPC over a loopback WebSocket                                                                                                                                                               |
| The wire format is already written                    | `packages/agent/src/headless-contract.ts` fixes the request/event envelope, resume and fork, stop reasons, and one permission vocabulary that fails `ask` **closed** with no interactive approver                                                                                                       |
| Linux has an enforcing sandbox                        | bubblewrap via ASRT, [#1440](https://github.com/copse-dev/agent-pane/pull/1440)–[#1442](https://github.com/copse-dev/agent-pane/pull/1442); `isProjectSandboxEnabled()` is a capability question, not a platform one                                                                                    |

Every seam a remote host would need to rebind is already an injection point:
`AgentHost.emit`, the approval / ask-user / SSH-prompt / staged-diff handlers, the shell
output sink, `SecretCipher`, `ElectronAppRuntime`, and `configureThreadStore`.

This section originally ended "the runtime is portable and unused". That is no longer true, and
the change is the point: `src/main/services/container-runtime/worker-entry.ts` now calls
`runHeadlessAgent` inside a guest container, so main-process code drives the portable runtime
off the desktop today. `scripts/autonomy-regression-agent.mts` is the other caller, and
`scripts/verify-agent-path-import.mts` imports it without calling it, purely to prove the graph
loads. The portability argument below is therefore settled by shipped code rather than by
inspection; what is still missing is ownership.

## Where execution runs today

| Piece                           | Local   | SSH workspace | ACP over SSH           | Container run                                                                                 | Managed / Cursor agents |
| ------------------------------- | ------- | ------------- | ---------------------- | --------------------------------------------------------------------------------------------- | ----------------------- |
| Agent loop                      | desktop | desktop       | remote (foreign agent) | **guest**                                                                                     | provider                |
| Shell, fs, git, search          | desktop | remote        | remote                 | **guest**                                                                                     | provider                |
| Permission gate, diff queue     | desktop | desktop       | desktop                | **guest** (defers outward effects)                                                            | provider                |
| Thread store                    | desktop | desktop       | desktop                | host run dir; result as `refs/copse/runs/<id>`                                                | provider (reattachable) |
| Provider credentials            | desktop | desktop       | agent's own            | one key in the guest                                                                          | provider                |
| **Survives the laptop closing** | no      | no            | no                     | partly — the guest does not need the window, but there is no attach and the host must collect | yes                     |

## The premise, corrected

The instinct is that offloading is a transport problem. It is not: SSH already carries the
tool layer, and the loop is already portable. Offloading is an **ownership** problem.

Exactly one process may advance a thread's turn and append to its spine. Today that
invariant is upheld by there being only one process. The thread store's mutual exclusion is
an in-process mutex (`runSerialized`), **not** a file lock — two processes over one
`~/.copse/workspace` have no mutual exclusion at all. So the first thing to build is not a
daemon; it is a lease.

The second correction: "the desktop stays in charge" and "the remote keeps running" are only
compatible if _in charge_ means holding policy and the right to revoke, not holding the
turn. A desktop that must be reachable for the run to proceed has not offloaded anything.

## Binding decisions

1. **The worker is a Copse process, not a foreign agent.** It runs the same
   `runHeadlessAgent` stack over the headless contract (_2026-10-16: `runHeadlessAgent` speaks
   no contract today; proposed: attach over ACP — as `thread-in-container.md` T2 already says —
   with the execution contract carrying budgets, policy and the lease_). This is what separates the plan from
   `acp-over-ssh.md` (someone else's loop) and `managed-agent-environments.md` (someone
   else's runtime).
2. **Ownership is a fenced, per-thread writer lease** with an owner id, a monotonic epoch, and
   a heartbeat, stored beside the thread. A process that does not hold the lease may read and
   stream but must refuse to advance a turn or append to the spine. Presence heartbeats
   without fencing are insufficient — this is `copse-cloud-workspaces.md`'s split-brain risk
   and it is the whole ballgame.
3. **Detach is the normal case, not an error path.** The desktop disconnecting is an
   `attach`/`detach` on a run the worker owns. Connection loss must never terminate a run, and
   must never be inferred as consent to continue.
4. **The worker owns the transcript.** It appends to the spine, so a disconnected turn is
   complete when the desktop returns. Locally this is now true of main: since 2026-10-16
   the process running a dispatched turn writes its transcript and the window only draws
   it (`mobile-web-experience.md` L1, `client-server-split.md` step 1a). The worker reuses
   that writer; it does not add a second one.
5. **No new listening surface.** The worker channel travels over the SSH workspace's existing
   ControlMaster forward. The sidecar WebSocket bridge binds loopback and fabricates
   `event.senderFrame` so existing guards pass; pointing it at a network peer would expose the
   whole IPC handler table, which `mobile-web-experience.md` refuses for good reason.
6. **Unattended is a mode, not a policy.** Guarded YOLO covers what the harm gate allows;
   everything else resolves to `allow`, `deny`, or `defer`, never a modal nobody can answer.
   A run ends by budget, completion, or the user. Budgets are mandatory.
7. **YOLO requires proven containment.** The worker advertises its sandbox state and the
   desktop refuses to arm unattended mode without an enforcing backend. An unsandboxed remote
   in YOLO is total trust of that machine, and must be an explicit, per-host decision.
8. **Keys stay on the desktop unless the user leases one out.** By default a remote worker
   sends its model calls through the desktop, as container runs do through their host, so
   keys never leave it and a run pauses while the desktop is away. The user can opt a worker
   host in, per host and per provider, to holding a short-lived key for the duration of its
   lease: revoked or expired when the lease ends, named in the run record, and narrower than
   the user's main key where the provider supports that. Only an opted-in host keeps running
   with the desktop closed. This departs from the "keys never leave the desktop" line held by
   `ssh-remote-repo.md` and `unattended-runs.md` only for hosts the user chose (decided 27
   November 2026, `harness-worker-roadmap.md`).
   **As built for SSH hosts (R3 step 4, 28 November 2026)** this is narrower than written:
   no provider offers Copse a short-lived key to mint. Each host has a switch, off by
   default, that lends its turns the desktop's own keys (decided 29 November 2026); as the
   advanced option the user saves a long-lived key made at the provider for that host
   alone, which is used instead. The worker uses either only in memory and only for a
   turn's models until the turn ends or four hours pass, but the key itself lives until the
   user revokes it at the provider, and anyone with that account on the host can read it
   while a turn runs. The app logs which providers' keys went to
   which host for which thread, not the keys. Leased calls are held to the same per-turn
   token budget as relayed ones (decision 6), by the worker; only the provider's own spend
   limit binds a host that ignores it, which the settings copy tells the user to set.
9. **The worker runs under a non-human principal.** It must not inherit the ambient
   credentials or remembered approvals of whoever last opened the project
   (`execution-runtime-security.md` Decision 11). Takeover is an explicit lease transition.

## Phases

Each phase is independently useful and independently shippable. O0 and O1 are the ones that
do not already have a plan of their own.

### O0 — the worker entry

A Node entry that runs the headless host stack on a remote host: no Electron, no window, an
explicit profile. The sidecar's `electron` shim already proves the bundle builds; the verify
script already proves the import graph is clean.

The mechanism is not this plan's to invent. [`client-server-split.md`](client-server-split.md)
([#2312](https://github.com/copse-dev/agent-pane/issues/2312)) owns it, and is already
moving: step 1, the versioned API protocol frozen as a published schema, has landed; step 2
is the `ShellHost` interface for the 30 Electron-touching files; step 4 produces `copse-core`,
"a daemon with three front doors: Electron IPC, WebSocket, and the ACP agent server".

That daemon **is** this plan's worker. O0 is therefore not a second attempt at the split but
its first remote consumer: it packages `copse-core` for a second machine and adds what a
remote deployment needs that a local daemon does not — a sandbox-state handshake, and the
lease in O1. If step 4 lands first, O0 is a packaging step.

**Delivered for a container.** `thread-in-container.md` shipped exactly this worker:
`container-runtime/worker-entry.ts`, bundled standalone as `dist/main/thread-container-worker.cjs`,
running `runHeadlessAgent` as an unprivileged user with bubblewrap active inside the guest. O0
is therefore no longer "build a worker" but "point that worker at a machine that is not a
disposable local container" — a host that outlives the run, whose sandbox state is handshaked
rather than attested once at spawn.

_Exit gate:_ the same worker bundle runs a real turn on a second machine with bubblewrap
active, with `electron` absent from the bundle, and emits a valid headless-contract event
stream.

### O1 — the writer lease

Fenced per-thread ownership in the thread store: acquire, heartbeat, expire, take over. The
desktop and the worker both honour it. Stale-owner recovery is specified by
`acp-session-continuity.md`'s writer lease; this generalises it beyond ACP.

This is the half nothing has built. `thread-in-container.md` parks it as T2 and names the same
mechanism — "the per-thread writer lease from `acp-session-continuity.md` so desktop and guest
never both advance a turn" — so O1 and T2 should be one piece of work, not two.

Landed for turns (25 November 2026). `packages/thread-store/src/writer-lease.ts` keeps a
`writer.lease.<epoch>` record in the thread directory: owner (host, pid, per-process id), an
epoch that rises on every acquisition and is never reused, and a heartbeat with a 30 s
time-to-live. A takeover creates the next epoch's record with an exclusive hard link, so of
several contenders exactly one wins and there is no lock to leave behind; a release marks the
record released instead of deleting it. A holder whose pid
is gone on the same host frees the lease at once, so a relaunch after a crash does not wait
out the expiry; a holder on another host is only taken over after it. The dispatcher
(`agent-dispatcher.ts`, through `thread-writer-lease.ts`) takes the lease inside its
per-thread slot before it opens the transcript, renews it every 10 s while the turn runs,
stops the turn if a renewal finds the lease taken over, and refuses a thread another process
holds with `AgentTurnBusyError`. Headless runs that keep their history in memory do not take
it.

A turn that loses its lease is fenced: the dispatcher stops the run, skips its history
checkpoints and final commit, and its transcript writes nothing more, not even a closing
status, so the new holder's writes are the only ones after the takeover. A loss found before
the run starts means it never starts. Still open: the epoch is not yet checked at the store's
write sites, so a write already issued when the loss is noticed can still land; and writes
outside a turn (renderer saves, history edits) do not take the lease. The worker needs both before it
writes a thread the desktop can also see. The multi-process race and kill-takeover tests are
in `writer-lease.test.ts`.

_Exit gate:_ two processes race for one thread and exactly one advances it. Killing the owner
lets another process on the same host take over at once (its pid is gone), and one on another
host only after expiry. No duplicate provider turn, commit, or spine
append under a partition.

### O2 — attach, detach, reattach

The desktop streams a worker-owned run over the ControlMaster forward and detaches without
stopping it. Requires moving the chunk-to-message reducer into main
(`mobile-web-experience.md` L1) so the transcript survives the window.

**Prerequisite landed locally (2026-10-16).** The reducer is shared and main writes
dispatched turns (`turn-transcript-writer.ts`), and on macOS a window closed mid-turn
detaches and reattaches by reloading from disk. That is O2's local shape with no transport:
detach is already the normal case for the window, not an error path. What O2 still adds is
attaching over the ControlMaster forward and the lease from O1 underneath it.
Local mid-turn reattachment restores the runtime transcript and reducer checkpoint;
pending decisions replay with their existing ids.

_Exit gate:_ disconnect the desktop mid-turn, sleep the machine, reconnect. The transcript is
complete and the run converged exactly once.

### O3 — approvals with nobody watching

Guarded YOLO plus deferral mode on the worker; the deferred queue surfaces on the desktop when
it returns. D0–D1 of [`deferred-approvals.md`](deferred-approvals.md) are landed — the `defer`
outcome and its durable append-only queue exist. What is missing is D2's review surface and an
approver that is not the local UI.

**Delivered for a container.** The unattended ledger, its mutual exclusion with Guarded YOLO,
and a fail-closed handler proving zero prompts are on `main`; a deferred `git push` is queued
under `shell-outward-effect` and never runs. D2's review surface is still missing, and is
`thread-in-container.md`'s T3.

_Exit gate:_ an unattended run never blocks on a modal. Every deferred request replays against
the same execution context or fails loudly when that context is gone.

### O4 — leased credentials and egress

**Delivered for a container, and more strictly than this plan proposed.** The guest runs
`--network none` with a per-origin unix-socket broker and a connection log, and exactly one
provider key travels in, blanked from the environment before any child spawns. That is
`execution-runtime-security.md` R3's broker-only egress, met for this runtime. What remains for
a second machine is scoping the key's lifetime to the lease rather than to a single run.

### O5 — triggers while the desktop is away

The background supervisor already survives renderer close and app restart, reconciles on
startup, and fails closed when the execution target drifts from its snapshot. Run it on the
worker. Always-available ingress remains out of scope.

### O6 — take-back and hand-off

Move a live thread between desktop and worker, and between two workers, as a lease transition.

## Test plan

- Lease unit tests for acquire, expire, epoch fencing, and concurrent takeover.
- A partition test that severs the channel mid-turn and asserts exactly one converged run.
- The autonomy container harness, already used for unattended evals, extended to run against a
  worker rather than in-process.
- A sandbox-state test proving the desktop refuses to arm YOLO against a worker without an
  enforcing backend.
- No new e2e tier: the worker has no UI. Desktop-side attach and detach need focused visual
  evidence per `AGENTS.md`.

## Risks and open questions

- **Split-brain is the plan's central risk.** Everything else is recoverable; two loops
  advancing one thread is not.
- **Cross-process thread-store locking covers turns only.** O1's lease excludes a second
  turn; writes outside a turn and epoch checks at write sites are still to come.
- **A deferral queue nobody reads** is the failure mode of O3 — the same risk
  `deferred-approvals.md` names for itself.
- **Prompt injection over a long horizon** is materially worse with no human in the loop and a
  machine the user is not watching.
- **Open: does the worker need the repo, or a checkout of it?** Reusing the SSH workspace's
  remote root is the cheap answer and couples the worker to that host.
- **Open: what does the desktop show for a run it does not own?** `mission-control.md` is the
  natural home for the answer.

## Non-goals

- Multi-user or collaborative editing of one thread.
- Moving the loop to a Copse-operated cloud by default. The worker is a machine the user
  already has.
- Replacing managed agents. Provider-hosted runs stay a separate, supported path.
- A public listening service. Everything travels over SSH the user already configured.

## Relationship to existing plans

[`thread-in-container.md`](thread-in-container.md) is the closest sibling and now the senior
one: it owns the runtime, the contained-effect gate, the egress broker and the credential
narrowing, and it proved the loop-in-guest direction end to end. This plan owns the half it
parks — ownership and hand-off — and its O1/O2 are that plan's T2 stated as a design. Where
the two disagree, the shipped prototype wins.

Its parents are
[`library-splits.md`](library-splits.md), which did the extraction that makes the question
worth asking, and [`client-server-split.md`](client-server-split.md), which owns the daemon
O0 consumes; this plan is the product capability that daemon unlocks once it can run on a
machine the user is not sitting at, and says nothing about how the packages are cut or how
the protocol is versioned.
It also consumes `copse-cloud-workspaces.md` C7 (detached worker, lease, ownership transfer),
`deferred-approvals.md` D2 (a review surface an absent user can reach),
`unattended-runs.md` U2–U3 (the unattended mode and its budgets),
`acp-session-continuity.md` (writer lease and durable session binding),
`headless-automation-contract.md` Phase 4 (the CLI/worker surface the contract was written
for), `execution-runtime-security.md` (principal, grant, capability model), and
`mobile-web-experience.md` L1 (main-owned transcript). It supplies what none of them own: the
decision that the worker runs _Copse's_ loop, and the lease that makes handing it over safe.
