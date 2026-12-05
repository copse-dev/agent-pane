# Agent development environment

Operational reference for running, seeding, and validating Copse. The rules that apply to every
change stay in [`AGENTS.md`](../AGENTS.md); this guide holds environment-specific mechanics that are
useful only when that workflow needs them.

## Task brief and completion evidence

Before implementation, record a short brief in the owning issue or task:

- the user problem and observable acceptance examples;
- scope, exclusions, and the current base revision;
- risk and applicable contracts, especially permissions, persistence, auth/billing, and CI/release controls;
- the smallest validation that can establish the outcome, plus required broader gates.

Use the [product definition of done](product-definition-of-done-audit.md#definition-of-done).
At handoff, state what changed, the final source SHA, the exact checks and results (or immutable run
links), independent review evidence when it exists, and anything unverified. For a visible change,
record the focused visual-review result rather than treating screenshot generation as review. Replace
stale draft or intermediate validation notes with the final-head result, while retaining unresolved
failures under remaining work. Link remaining work instead of closing an issue based only on a
related implementation. The PR template asks for the same evidence; do not paste an entire task
transcript into it.

To choose the next PR or hand one off, run `pnpm run backlog:snapshot` and share its rendering
rather than having every agent poll every PR. It is a read-only snapshot, not a source of truth;
see [backlog snapshot](backlog-snapshot.md) for the groups it reports and how it detects them.

Keep a small active queue with an accountable owner for each commitment. Historical plans remain
design references. The [Shipping quality roadmap](plans/sdlc-improvement-roadmap.md) is tracked in
[#1373](https://github.com/copse-dev/agent-pane/issues/1373); task-evidence adoption remains open in
[#2718](https://github.com/copse-dev/agent-pane/issues/2718) until five completed changes demonstrate
the convention. These records do not establish or change branch-review requirements.

### Coordinating two workers

Give each worker one outcome, its owned paths, acceptance examples and a shared brief location.
Keep the brief in the project and use `update_todos` for each chat's saved plan. A verifier should
report failures to the repair owner rather than silently editing the same files. Assign one
controller to the GUI and serialize native suites; record each runtime's checkout, profile,
ports and owned processes in the task evidence before launch.

Use `list_threads` with `project_id`, a narrow `query`, and `include_state: true` to retrieve
saved briefs, plans, recorded checkout metadata and native commit/PR receipts in one bounded
response. State pages default to 10 results and accept at most 20; use `offset` to continue.
State titles are capped at 240 characters with an explicit truncation flag; mentioned PR links
and other unneeded catalog fields are omitted. Truncation and omitted counts are explicit.
Ordinary catalog searches retain their existing pagination. This uses the existing
conversation-read consent and grants no sending access.

The state is saved metadata, not a live resource lock or a verification verdict. Confirm actual
checkout ownership before writing. An idle chat or completed todo does not establish acceptance;
check the exact commit, test result and outstanding gaps. Native production receipts identify
what the thread created; a mentioned PR link is not a production receipt. Read detailed evidence
only when the compact state leaves a specific question unanswered.

## Runtime and standard scripts

For a removable-drive toolchain, see [portable development](portable-development.md).

Copse is an Electron desktop app with no backend service. `make run` is the normal entry point: it
runs `check-node`, content-addresses dependency and build inputs, verifies the complete `dist/` tree,
and then starts the app. It is safe to repeat and does the minimum work needed even after branch
switches or edits with preserved mtimes. `make build` stops after syncing the build, and `make clean`
drops `dist/` and the dev-sync fingerprints.

The standard scripts live in `package.json`; use `dev`, `build`, `start`, `typecheck`, `lint`,
`format:check`, `test`, `test:e2e`, and `check` rather than recreating their behavior. Reach for
`dev` over `make run` when you want watch mode rather than a single build.

The repo pins the Node 24 LTS release in `.nvmrc` and requires a Node release with the
CVE-2026-111497 fix (24.22.1+ on the 24 line, 26.12.1+ on the 26 line, or a newer major) plus
pnpm (`packageManager`: `pnpm@10.34.5`; enable with `corepack enable`). Both nvm
and fnm read `.nvmrc`. Tooling under `scripts/*.mts` uses native TypeScript type
stripping.

Installs use pnpm’s default isolated linker with `package-import-method=auto`
(`.npmrc`: prefer clone, then hardlink, then copy) so packages are symlinked
through `node_modules/.pnpm` while store bytes are shared when the filesystem
allows. Agent-prepared worktrees route Corepack, the pnpm store, Electron downloads and extracted
runtime, and gortex through fixed directories under `~/.copse/cache/`. The read-only
`preflight_worktree` reports the current project's package-manager and declared setup readiness.
Pass its `planFingerprint` to one approved `prepare_worktree` call to install locked dependencies
and run the setup declared in `.copse/worktree-preparation.json`. This repository declares its
Electron/ChromeDriver/native/gortex steps there; other projects need none of those artifacts.
Python projects automatically use locked uv workspace sync (`pyproject.toml` + `uv.lock`) or
wheel-only pip installation when every root requirement is exact and SHA-256-hashed. They need an
installed compatible Python (and uv for uv projects), but no Copse declaration. Preflight leaves the
project and shared caches read-only, using disposable scratch for manager bookkeeping.
See [project worktree preparation](plans/project-worktree-preparation.md).

New thread worktrees also receive copy-on-write clones of the project checkout's git-ignored
content (`node_modules`, build output), so they do not start empty. This is best effort and only
happens where the filesystem can reflink within one volume (APFS, btrfs, XFS); otherwise nothing is
copied. Secret-like paths (`.env*`, `*.pem`, `.ssh`, `.npmrc`, and similar) and absolute or
project-escaping symlinks are never cloned. Cloning does not make a worktree prepared:
`preflight_worktree` still decides readiness. See `src/main/services/worktree-ignored-clone.ts`.

Cursor Cloud setup normally installs the pinned version through `.cursor/cloud-setup.sh`. If an
older executable still shadows it, activate the repo version:

```bash
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm install
nvm use
export PATH="$HOME/.nvm/versions/node/v$(cat .nvmrc)/bin:$PATH"
```

With fnm, run `fnm install && fnm use` from the repository root instead.

Confirm with `node -v` before debugging a tooling failure.

**A desktop app's `node` can break installs on macOS.** Some apps bundle a Node and add its
directory to `PATH`; the ChatGPT app adds `/Applications/ChatGPT.app/Contents/Resources`. That
binary is signed with the hardened runtime and library validation, so it refuses unsigned or
third-party native modules. The Corepack `pnpm` shim starts with `#!/usr/bin/env node`, so when that
directory comes first, pnpm and every install script run on it, and each native step fails with
`ERR_DLOPEN_FAILED` (`… not valid for use in process: mapping process and mapped file
(non-platform) have different Team IDs`). The nodejs.org build that nvm and fnm install, and
Homebrew's Node, load the same files. `scripts/check-node-version.cjs` catches this on macOS. It runs
as `pnpm:devPreinstall`, because pnpm builds allowed dependencies (electron-chromedriver's install
loads a native addon) before the root `preinstall`, and again as `preinstall` and the first
postinstall step. It loads a native addon from the dependency tree, or,
before one is installed, reads the binary's `codesign` flags, then stops with the binary's path.
Run `which -a node`, put nvm's or Homebrew's Node first on `PATH` (or drop the app's directory),
and rerun `pnpm install`. `nvm use` alone is not enough when nvm's directory is already on `PATH`
behind the app's: nvm rewrites that entry in place, so the order stays the same (which is also why
`make run`, which runs `nvm use`, does not help). Run `nvm use && export PATH="$NVM_BIN:$PATH"`
instead. When a postinstall step itself fails to load a native module,
`prepare-native-artifacts.mts` restates dyld's full reason on short lines, because pnpm's reporter
cuts long lines at the terminal width.

### Claude Code cloud sessions

Claude Code cloud containers run as root on Linux, default to Node 22, and lack the packages CI
installs. `.claude/cloud-setup.sh` makes a fresh container ready: it links `/opt/node24/bin`
into `~/.local/bin` (ahead of Node 22 on the image's `PATH`), activates the pinned pnpm,
installs `bubblewrap`, `socat`, `openssh-client` and CI's Noto fonts with apt, then runs `pnpm install`,
`check-prepared-worktree.mts` and `pnpm run build`. It is idempotent: about a minute cold and
15 seconds again. Call it from the cloud environment's setup script, which runs from the
directory holding the checkout:

```bash
[ -f agent-pane/.claude/cloud-setup.sh ] && (cd agent-pane && bash .claude/cloud-setup.sh)
```

or run `bash .claude/cloud-setup.sh` from the repository root in a session that started without it.

As root, the project sandbox's bubblewrap invocation starts and then fails every command with
`apply-seccomp: write /proc/self/uid_map: Operation not permitted`. `pnpm test` and the
`run-e2e.mts` launchers therefore re-execute themselves as uid 1000 in a user namespace
(`unshare -U --map-user=1000 --map-group=1000`) when they start as root on Linux, which maps that
user back to root, so the checkout stays writable. Nothing else changes: CI runners and developer
machines are not root and never re-execute. `COPSE_ROOT_USERNS=0` keeps a run as root. The e2e
launchers stop before any spec when `bwrap` or `socat` is missing, naming the package, because
approval specs would otherwise pass or fail on the "No project sandbox is available" copy. Unit
runs carry on, and the sandbox tests skip or fail naming the missing dependency.

Network limits that still apply:

- `pnpm run test:e2e*` and `test:demo` first download the reference screenshots from the public
  R2 bucket (`pub-7ec931b58a7b480ba1cd3e535dc12f3c.r2.dev`). An environment on the default
  network allowlist refuses that host, and the launcher stops with `fetch failed`. Add the host to
  the environment's allowed domains. Node's `fetch` reaches the egress proxy only with
  `NODE_USE_ENV_PROXY=1` exported. To run specs for their assertions without the baselines,
  start wdio directly:
  `unshare -U --map-user=1000 --map-group=1000 -- xvfb-run --auto-servernum -- node_modules/.bin/wdio run wdio.ci.conf.ts --spec tests/e2e/<name>.e2e.ts`.
- GitHub's GraphQL API and Actions artifact storage are unreachable: `gh api repos/...` and
  `gh run view --log` work, `gh pr view` and `gh run download` do not.
- Until #4409 is fixed, an IPv6-disabled container needs a `socat -4` shim for tests that use the
  sandbox's network bridge.

The image's global git config signs commits (`commit.gpgsign=true`) through a loopback signer.
Leave it on for your own commits; tests that commit should isolate themselves from global git
config rather than rely on it being off.

## Container engines on macOS

Container-backed development scripts use a small engine boundary instead of assuming
the Docker CLI. `COPSE_CONTAINER_ENGINE` accepts `auto`, `apple`, or `docker`:

- `auto` (the default) prefers a ready Apple container service on an Apple silicon
  Mac, then falls back to Docker before starting any build or container.
- `apple` requires Apple silicon, macOS 26 or newer, the signed
  [Apple container](https://apple.github.io/container/documentation/) package, and a
  running service (`container system start`). It never silently falls back.
- `docker` requires a reachable Docker daemon and preserves the previous commands.

Copse Reviewer's validation cells (`copse-review pr`, `--backend container`) read the same
variable; `auto` there tries Docker, Podman, then Apple container. Choose Podman for the reviewer
with `copse-review pr --engine podman`, not with the variable, which the app rejects as `podman`. See
[`packages/review/README.md`](../packages/review/README.md#reviewing-a-pull-request-on-this-machine-copse-review-pr).

The autonomy regression is portable across those engines:

```bash
COPSE_CONTAINER_ENGINE=apple pnpm run eval:autonomy
COPSE_CONTAINER_ENGINE=docker pnpm run eval:autonomy
```

For a model server bound to loopback, Apple container resolves
`host.container.internal`; create Apple's localhost DNS entry once as documented by
the project:

```bash
sudo container system dns create host.container.internal --localhost 203.0.113.113
```

The Apple mapping preserves the read-only root, dropped capabilities, resource
limits, tmpfs work areas, and artifact mount. It uses an `nproc` ulimit in place of
Docker's PID-limit flag because Apple container does not expose a direct equivalent.
Do not treat Apple container's `--internal` network as an egress security boundary;
the runtime's [host-only network issue](https://github.com/apple/container/issues/2062)
remains open. These development/eval workloads retain the same network access their
Docker versions had.

Unattended **thread-in-container** runs from the app (`containerRunsEnabled`) run on either
engine, chosen once per run before the worker image is built. The same variable picks one
(`docker` or `apple`, never falling back); with `auto` the app prefers **Docker** when its
daemon answers — the reverse of the scripts' order — and otherwise a ready Apple container
on Apple silicon. Under Apple container the run does not use `--internal` networks: the
guest gets `--network none` (loopback only) and its only way out is the stdio egress link.
The attestation names the engine and its isolation (a VM per container), and the run is
refused if Apple container did not apply every hardening flag it was asked for. What each
engine enforces, and how, is in
[`thread-in-container.md`](plans/thread-in-container.md#apple-container-as-the-host-engine).
The opt-in end-to-end test runs on Apple container with
`COPSE_THREAD_CONTAINER_E2E=apple` (and on Docker with `=1`). The Docker path runs in CI from the
advisory `thread-container.yml` workflow (PRs touching the runtime, nightly, manual dispatch); it
is not part of the required `CI Passed` gate yet.

The shared CI runner image can also run on Apple container without Compose. See
[`ci-runners/README.md`](../ci-runners/README.md#apple-container--apple-silicon-macs)
and `pnpm run runners:apple -- --help`. Linux/cloud fleets, remote e2e hosts, and
third-party benchmark harnesses stay on Docker where they rely on Compose, Docker
sockets, or Linux host provisioning.

## Headless GUI development

The Cloud VM exposes a VNC desktop on `DISPLAY=:1`, so launch the app with
`DISPLAY=:1 npm run dev`. Prefer WebdriverIO for repeatable evidence; use VNC to debug layout or
runtime behavior.

Known environment behavior:

- A first `npm run dev` can transiently read `dist/main/index.js` while the initial bundle is being
  written. Run `npm run build` once first or restart the watcher if it reports a startup syntax error.
- Headless GPU and D-Bus initialization errors are usually benign when the app still renders. An
  explicit Electron launch may use `--disable-gpu` to quiet them.
- The VNC screen blanker can cover a healthy app after roughly ten seconds without a real X input
  event. Pointer warps do not reset it. For a recording, an unbound real key event keeps it awake:

  ```bash
  while true; do DISPLAY=:1 xdotool key F15; sleep 0.5; done
  ```

## Linux packages

Linux is not a supported release target yet (#1382), but the app packages and runs there, which is
how a cloud container can run a real build:

- `pnpm run pack:linux` writes `release/linux-unpacked/copse`; `pnpm run dist:linux` also writes an
  x64 AppImage, `.deb` and `tar.gz`. Neither publishes. The advisory `linux-package.yml` workflow
  builds the same three, installs the `.deb` and uploads them.
- Both skip electron-builder's native rebuild (`-c.npmRebuild=false`). Every native addon is
  Node-API, and the rebuild deletes node-pty's `build/` before fetching Electron headers, so an
  offline or proxied fetch leaves an app that cannot load `pty.node`. If that already happened,
  `pnpm rebuild node-pty` restores it; `scripts/after-pack.cjs` refuses to package without it.
- `copse --release-smoke-test` checks a PTY and thread persistence without opening a window. Run
  it under `xvfb-run -a`, with `--no-sandbox` when running as root, and with `COPSE_DIR` set to a
  scratch profile. The `.deb` depends on `bubblewrap` and `socat`, so an installed package runs
  project commands inside the Linux sandbox; a container that forbids nested user namespaces
  reports `apply-seccomp: write /proc/self/uid_map: Operation not permitted` for packaged and
  development builds alike.
- The main window has no minimize, maximize or close controls on Linux yet, and auto-update is
  macOS-only; upgrade by installing a newer package.

## Launching Copse from a Copse agent session

Do not run `make run`, `pnpm start`, `pnpm run dev`, or `open` from an agent shell to see a branch
build. Each fails in a different way:

- An ACP agent's own shell is nested inside its session sandbox, and Copse's `run_shell` auto-runs
  `make run` inside the project sandbox. Neither can reach the macOS window server, and no sandbox
  denial signature offers the outside retry for it.
- `make run` blocks for the app's lifetime, and a silent `run_shell` is killed after five minutes.
- Without a separate profile, the new instance shares `~/.copse` with the Copse you are talking to,
  loses Electron's single-instance lock, focuses the live window, and quits.

Build in the shell, then launch through the `launch_gui_app` tool, which asks for approval each time
and opens the app through Launch Services from the host process:

1. In an agent-prepared worktree, run `make build` through `run_shell`.
2. Resolve the bundle: `realpath node_modules/electron/dist/Copse.app` (a path under
   `~/.copse/cache/electron-dist/<version>/`).
3. Call `launch_gui_app` with:
   - `target`: that absolute `Copse.app` path;
   - `args`: the **absolute** path to this worktree's `dist/main/index.js` — Launch Services starts
     the app in `/`, so a relative path does not resolve;
   - `env`: `{ "COPSE_DIR": "<worktree>/.tmp/launch-profile" }`, plus `COPSE_PANEL_MOCK_LLM=1` when a
     model is not needed. `COPSE_DIR` moves every store, not only `user-data/`, so the branch build
     cannot touch the live app's threads, worktrees, or hooks. Reusing a profile directory focuses
     the instance already using it.
4. Confirm it started: `user-data/SingletonLock` exists under that profile, and
   `user-data/config.json` records a `mainWindowState` window. A successful tool result only means
   `/usr/bin/open` accepted the request.

The instance stays open after the turn ends; quit it from the Dock or menu when finished. This path is
macOS-only and unavailable in SSH workspaces. It is a manual look, not visual evidence: user-visible
changes still need a focused WebdriverIO spec (see [Visual validation](#visual-validation)).

## Cloning another repo from an agent session

An agent's own shell tool (not Copse's `run_shell`) is sandboxed separately: it is wrapped by its own
egress proxy with no allowlist for arbitrary external hosts, and the command never runs through
Copse's spawn path, so none of `run_shell`'s sandbox-denial-signature handling (which auto-retries a
known denial with elevation) ever sees it. A `git clone`/`fetch` of another repo run directly in that
shell fails with:

```
fatal: unable to access 'https://github.com/...': CONNECT tunnel failed, response 403
```

That is sandbox containment, not an app bug, and retrying the same command in the same shell fails the
same way. For the current project's own origin, use the `copse` MCP server's `git_fetch` tool. To
clone or fetch a different repo entirely, use its `run_shell` tool instead (set
`expects_sandbox_block: true` to ask up front) — both run through Copse's host command path with real
network access, subject to the usual approval.

## Per-model behaviour

Do not branch on a model id string (`startsWith('gpt')`). Ask `modelCapabilities(selection)` from
`@copse/llm/model-capabilities.ts` for the transport, provider and per-model feature flags;
`scripts/model-id-routing.test.ts` fails on new prefix routing elsewhere. Unknown models get
conservative defaults. Field meanings, the matching rules and how to add a family are in the
[`@copse/llm` README](../packages/llm/README.md#model-capabilities-one-lookup-not-id-prefix-checks).

## Model-free agent runs

No provider key is needed to exercise the core loop. With no credentials Copse falls back to
`MockLLMProvider` (`packages/llm/src/mock-provider.ts`). Set `COPSE_PANEL_MOCK_LLM=1` to force it.
The unscripted smoke fallback can call a directory tool, but visual fixtures must register a
conversation with intentional prompts and replies.

Use `installMockScenario`, `prepareMockTurn`, or `prepareMockToolTurn` from
`tests/e2e/helpers/mock-scenario.ts`. Fixtures declare ordered responses, real tool calls and
expected results separately from the text entered in the composer. Holds support explicit release
and cancellation; prompt progress and streaming cadence are typed response fields. Exact user text
is the default. Machine-generated continuations may use a bounded `user: { includes: ... }` matcher.
See [natural conversation scenarios](testing-strategy.md#natural-conversation-scenarios).

`__COPSE_TEST_SCENARIOS__` gates the scenario runner and IPC bridge. `pnpm run build:release`
removes both and checks the main/preload bundles for leaked controls. Inline mock directives and
the regex script bridge are retired; the fixture source guard rejects them in executable scenarios.

## App data and seeded state

Everything Copse persists lives under one root, `~/.copse/` (`COPSE_DIR` moves the whole profile).
Keep `config.json` small: every `storage:set` makes the main process rewrite the whole file
synchronously, so large or append-only data (logs, ledgers) belongs in its own file next to it —
see `storageAppendFile` / `storageWriteFile` in `src/main/services/storage/user-data-files.ts`.

| Path                                                                                 | Contents                                                              |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `user-data/config.json`                                                              | projects, `activeProjectId`, workspace root, plugin settings          |
| `user-data/settings.json`                                                            | settings, including encrypted API keys                                |
| `user-data/` (rest)                                                                  | `mcp.json`, `tools/`, browser profiles, `gortex/` semantic index      |
| `user-data/usage-events.jsonl`                                                       | usage ledger, one JSON event per line (90 days; Settings → Usage)     |
| `user-data/thread-action-assessments-v1.json`                                        | Needs action sort: one verdict per thread and the hourly model budget |
| `user-data/apple-development/logs/<operationId>.log`                                 | build output of Apple Development operations                          |
| `workspace/<projectId>/<threadId>/`                                                  | threads, tasks, decision log, deferred approvals                      |
| `workspace/<projectId>/terminal-history`                                             | shared HISTFILE for the project's interactive Shells-tab PTYs (#2433) |
| `worktrees/`                                                                         | Copse-managed Git worktrees                                           |
| `knowledge/`, `long-tasks/`, `roadmap-review/`, `pack-tool-snapshots/`, `hooks.json` | per-feature stores                                                    |

Electron's `userData` used to default to `<appData>/copse-panel` (`~/Library/Application Support/`
on macOS), which split the profile across two unrelated directories. `app-init.ts` now points it at
`~/.copse/user-data/` and migrates a legacy directory across on first launch;
`COPSE_PANEL_USER_DATA` still pins an exact directory and skips migration.

`pnpm run dev` (and `make run-dev`) launches against `~/.copse-dev` instead, so the watch loop keeps
its own persistent threads, settings, and plugins — and its own Electron single-instance lock, which
is what lets a dev build and `make run` be open at the same time. Setting `COPSE_DIR` or
`COPSE_PANEL_USER_DATA` yourself disables that default, including setting `COPSE_DIR=~/.copse` to
reproduce something against the everyday profile.

To bypass the native “Open Folder” dialog, pre-seed a `projects` entry and `activeProjectId`.

Chat threads do not live in `config.json`. They use the filesystem-native store at
`~/.copse/workspace/<projectId>/<threadId>/`, with `meta.json`, append-only `events.jsonl`, OKF
`messages/*.md`, and `blobs/*`. `COPSE_WORKSPACE_DIR` overrides just that root. The e2e harness and
unit tests point it at a disposable directory.

Use `writeSeedConfig` in `tests/e2e/helpers/seed-config.ts` to seed e2e state. It translates any
`threads:<projectId>` fixture array into the native thread directories; writing that key directly to
`config.json` no longer works. The thread store is mounted read-only into agent read tools for past
thread references. See [`thread-store-format.md`](thread-store-format.md).

Spec hooks run while the app is still alive, so remove profile, thread-store, checkout and fixture
trees with `removeE2eTree` (`tests/e2e/helpers/remove-tree.ts`), not a bare recursive `rmSync`: it
retries the `ENOTEMPTY` a concurrent write causes. It only absorbs a write already in flight. Never
point a fixture checkout at the thread-store root itself, and let a running turn finish (or reload
the session) before deleting a project the app is still writing.

## Focused validation

The post-edit hook runs `scripts/hook-file-check.mts` through the Copse, Cursor, and Claude hook
configs. It auto-applies oxfmt and reports oxlint findings, type-aware rules included. A reported
rewrite makes the agent's prior view stale, so re-read that file. `tsc` and ESLint, which stays the
lint gate, remain part of `npm run check:local` and the full `npm run check`.

While iterating, use a path/base-name/glob filter or the test oracle:

```bash
npm test -- thread-store
npm run oracle -- --explain
npm run oracle -- --run unit
npm run oracle -- --run e2e
```

A filter matching zero tests is an error. Trust an oracle subset only at `HIGH` confidence; `LOW`
lists blind spots and `broad` calls for the full tier. Every commit runs at least
`npm run check:local` plus any relevant focused tests; the risk-based fast path and mandatory
full-check surfaces are defined in
[`testing-strategy.md`](testing-strategy.md#choose-the-local-gate-by-risk).

The full `npm run check` routinely runs past a silent `run_shell`'s timeout once `tsc` or the unit
suite is mid-run (same timeout as [launching Copse](#launching-copse-from-a-copse-agent-session)) —
run it through `run_background` with `wake_on_completion`, not a foreground call, and read its
result against [`host-environment-test-noise.md`](host-environment-test-noise.md) before treating
every non-zero exit as a regression.

When a command needs `run_shell`'s outside-sandbox approval path, use an explicit
total deadline with a short foreground wait, for example
`{"command":"pnpm run check","timeout_ms":1800000,"yield_after_ms":1000}`.
The same approved process keeps running under the background supervisor; the
original deadline is not extended. Send the yielding call alone: the runner does
not infer dependencies or defer later tools batched alongside it. A still-running
receipt means end the turn and
wait for the completion wake before dependent edits or a validation claim. Inspect
the task's retained logs and exit status when woken; do not launch the command again.
This requires Background tasks to be enabled and honors its explicit Always ask or
Blocked policy by refusing the yield before startup. An ordinary finite foreground
call remains available. See [the permission contract](shell-permissions.md#bounded-foreground-yielding).

### Remote validation

Prefer the ordinary remote e2e loop when a cloud host is configured:

```bash
npm run e2e:remote -- run --detach
npm run e2e:remote -- wait <run-id>
```

Results land in `.tmp/remote-e2e/runs/<run-id>/`. With `COPSE_CI_REGISTRY`, `e2e:remote up` pulls a
pre-baked image. Use local `test:e2e` for macOS-specific behavior, where no remote host is available,
or when a skill requires an on-machine display. For native GUI behavior or authenticated real-agent
runs, use the isolated workflow in [`remote-agent-demo-debugging.md`](remote-agent-demo-debugging.md).

Use a spare macOS GUI machine when validation needs the real product and a real agent: authenticated
ACP inference, native macOS UI, GUI-only reproduction, or real-model demo recording. Isolate the app
profile and project workspace, keep at least one run visible, and pair it with focused WebdriverIO
evidence.

Inside a Copse agent session, send local Electron e2e through Copse's `run_shell` host path with the
same wrapper used by `test:e2e`:

```bash
node scripts/run-e2e.mts wdio.conf.ts --spec tests/e2e/example.e2e.ts
```

The direct script form lets the permission gate ask before launching it outside the project sandbox.
Electron and ChromeDriver then have the macOS host temp directories and services they need. The ACP
process's own shell remains nested inside its session sandbox and cannot provide that host access.

## Visual validation

Every visible change needs the smallest focused browser or Electron spec that seeds the target
state, asserts its DOM behavior, and saves a screenshot. Do not substitute a manual VNC glance.

A typical Electron fixture flow is:

1. Run `npm run build`.
2. Seed the app through `tests/e2e/helpers/seed-config.ts` with a project and active project id.
3. Launch with `COPSE_PANEL_MOCK_LLM=1 ANTHROPIC_API_KEY= OPENAI_API_KEY=` when the state needs the
   agent loop but not a real model.
4. Run the focused spec, for example
   `npm run test:e2e -- --spec tests/e2e/tool-display-live-mock.e2e.ts`.
5. Inspect the resulting image under `tests/e2e/screenshots/`.

The test oracle defines screenshot ownership. The CI run remains read-only and attaches changed
renders as an immutable artifact retained for 14 days. After a successful same-repository run, a
trusted follow-up validates those PNGs and pushes them as one bot commit on top of the rendered head
to a view-only `screenshot-compare/pr-<N>/<sha12>` branch. The parent PR's screenshot comment links
GitHub's compare view for that commit, so the image diff (2-up, swipe, onion skin) opens in the
browser with no download; the artifact link stays as the immutable record. The comment also shows a
Before/After table of up to 20 candidates with a link to the compare view for the rest. Screenshots
the PR touches come first under their own heading: reference PNGs the PR changes, and names that the
e2e specs it changes mention literally. Other candidates, usually rendering drift, fill the remaining
rows; each group is sorted by name. Its images are raw URLs pinned to the head SHA and the compare commit SHA, never a branch, so
they cannot change under the comment; they render inline only because this repository is public. The
compare branch is never merged, opens no PR, and runs no CI. A newer successful head replaces it,
and closing the parent deletes it. Runs never open a PR or update references. Review the screenshots
with the change; a compare view or artifact is evidence, not visual acceptance. The candidate set is
filtered for noise, drift, and ownership; raw renders remain in the run's shard artifacts.

CI invokes screenshot freshness checking with `--plan`, which is advisory. A broad regeneration
plan alone does not require `update-screenshots`; reserve that label for an intentional reference
refresh. The standalone `pnpm run check:screenshots` command reports stale references as a local
diagnostic and is not part of `pnpm run check`.

Screenshot review blocks merging. The publisher sets a `Screenshot review` commit status on every
same-repository PR head, which the default-branch ruleset requires beside `CI Passed`. It is pending
while candidates await a decision and passes when there are none. The publisher adds
`screenshots-need-review` while a decision is pending and removes it when there are no candidates
or a successful label or checkbox decision is recorded. Failed decisions keep the reminder.
A push rechecks screenshots for the new head and adds the label again if review is needed.
The evidence comment never stands in for a newer head: as soon as a push lands,
`.github/workflows/screenshot-review-push.yml` replaces it with a "Waiting for CI on `<sha>`"
notice and removes `screenshots-need-review`, writing no status, so no decision can be made before
the new head renders. A red CI run still publishes evidence when its `screenshot-artifacts` job
passed (it needs only precheck, build and e2e, so a lint or unit failure does not hold the review back); a red
run that rendered nothing replaces the notice with "No screenshots for `<sha>`" and the run link.
Lower layers of a screenshot stack are left to the stack gate, and stacks publish only from green
runs.
A maintainer decides with a label,
which `.github/workflows/screenshot-review-labels.yml` acts on and then removes:
`accept-screenshots` fast-forwards the PR branch to the compare commit, after checking that it is
one commit on the live head that only adds or updates PNGs under `tests/e2e/screenshots/`. It
pushes with the release App token so CI runs on the new head, and CI skips e2e there because the
commit only changes screenshots. `decline-screenshots` passes the check and commits nothing, for
unrelated drift or references that belong in another PR. A refused label is removed with a comment
saying why. To commit only some candidates, tick their checkboxes in the evidence comment and then
the last "Commit the ticked screenshots" box: `.github/workflows/screenshot-review-selection.yml`
(an `issue_comment` edit by a write-access user) advances the PR branch by one commit holding just
those PNGs, records the decision, and unticks the box with a comment if it refuses. The decision belongs to the head it was made on, so any push starts a new review.
Adding a label also re-runs CI on that head. After an accept, the fast-forward supersedes that run;
after a decline it is a repeat, and the publisher keeps the decision when the run lands. Promotion
and merge-back PRs from `main` or `release` pass the check without a decision.

Accepting references means committing the PNGs to the PR branch. Besides the label, the comment
gives the exact command: `git fetch origin screenshot-compare/pr-<N>/<sha12> && git cherry-pick <compare-commit>`
applies every candidate, and `git checkout <compare-commit> -- tests/e2e/screenshots/<name>.png`
after the fetch takes only some. When the whole reference set should be re-rendered, add
`update-screenshots`: CI runs the complete e2e reference set and the publisher pushes all of it to
the compare branch, previewing up to 20 in the comment, touched screenshots first. Remove the label after that run to avoid
repeating the full refresh. Committed references are CI's Linux renders. Accumulated drift is
accepted only on the nightly drift refresh PR (below) or a dedicated re-baseline PR with this
label: review every candidate for regressions before committing it, and never overwrite references
with local macOS renders. Do not accept unrelated drift on a feature PR just because CI captured
it. Forks and promotion PRs whose source is an integration branch get no compare
branch; download the artifact and commit the reviewed PNGs manually. Local filtering is implemented
by `scripts/lib/screenshot-scope.mts`; fixture determinism and tier selection are documented in
[`testing-strategy.md`](testing-strategy.md).

### Nightly screenshot drift refresh

One bot PR exists for screenshots, and only this one: the draft **Review accumulated screenshot
drift on main** PR from `screenshot-refresh/main`. It replaces the hand-made re-baseline PR (#3875).
Without it, every PR whose oracle selection is broad (it touches `tests/demo/`,
`src/shared/demo-scenarios.ts`, the lockfile, ...) re-renders everything and shows all of `main`'s
drift as unrelated candidates, and maintainers decline the same set on PR after PR. The refresh PR
carries that set instead, so it is reviewed once. No CI run or publisher opens a PR, and nothing
anywhere accepts or merges screenshots.

- **How it renders.** `.github/workflows/screenshot-refresh.yml` runs nightly (and on dispatch from
  `main`). Its branch is one empty commit on `main`. CI keys on that head branch on a same-repository
  PR into `main`: build and e2e run although the PR is a draft, the plan is `full` although the diff
  is empty, and `screenshot-artifacts` sets `SCREENSHOT_SCOPE=off`, because an empty diff owns no
  screenshot. The noise and flap filters stay on, so known render noise and oscillating shots are
  not offered. (`update-screenshots` turns every filter off: #3875 got 668 candidates, of which 183
  were substantive.) The branch name, not a label, marks the PR: it is present on the first `opened`
  run, and a label could be added to a feature PR and turn off its ownership scoping.
- **Why a bot PR.** The branch push and the PR use the release App token, because a `GITHUB_TOKEN`
  push or PR starts no workflow and the refresh is useless without its CI render. The token is
  minted in a job that checks out nothing.
- **How it is reviewed.** The publisher posts the usual evidence comment. Review it with
  [`pr-screenshot-review`](../.agents/skills/pr-screenshot-review/SKILL.md) and the triage steps
  below, tick the stable, intended shots and then **Commit the ticked screenshots** (or use the
  labels), then mark the PR ready and merge it. The screenshot-only commit skips e2e. Close the PR if
  nothing is committed. Known unstable captures recur every night until their capture is made
  deterministic; leave them unticked rather than raising filter thresholds.
- **When it moves.** At most one refresh PR is open. Each night `scripts/screenshot-refresh.mts`
  moves the branch to a new empty commit on the latest `main` under the open PR (a new head starts
  a new review), or opens a new draft when none is open. It skips the night when the `main` commit
  the newest refresh PR rendered is current, or when nothing since it reaches a render: no committed
  hash changed and the test oracle plans `skip`, the same answer that runs no e2e on a PR. It never
  moves the branch while the open PR carries a hand push, or a committed screenshot `main` has not
  changed since, so no decision `main` lacks is discarded: merge or close the PR first. Once `main`
  has changed every screenshot the PR committed, the branch moves again, because those reviews
  are superseded and merging them would put older renders back. While reviewed screenshots hold
  the branch after `main` has moved, the workflow keeps one comment on the PR naming them: a held
  refresh renders none of `main`'s newer drift, which then reaches feature PRs (#3985 held it for 16
  nights unnoticed). If its CI failed, re-run it, or dispatch the workflow with `force`.

### Triage a recurring candidate before re-baselining

Accepting a candidate re-baselines the symptom. Before ticking one, or adding `update-screenshots`,
classify why it differs. The noise filter only absorbs a few anti-aliased pixels (≤12 px or ≤0.08%
of the shot, see `scripts/filter-screenshots.mts`); anything larger is either a real change or a
spec that is not deterministic, and re-baselining fixes neither.

1. **Is it recurring?** The same shot appearing on PRs that do not touch its spec is unowned drift.
   Compare the before/after images of two unrelated PRs' evidence comments. Every full run renders
   the same drift; the filter only shows it to PRs whose diff owns the shot, so a PR touching a
   widely imported `src/` file shows all of it and a lockfile bump shows none. Find the merged
   change that moved the pixels without owning them, such as a spec that seeds `process.cwd()` and
   so renders this checkout's `AGENTS.md`, skills or branch.
2. **Measure it.** Diff the pair with `pixelmatch` (threshold 0.1) for the differing-pixel count and
   percentage, and compare dimensions. A changed height or width is a state race, never noise.
3. **Look at both images.** Name what differs before deciding:
   - live values (PIDs, CPU/memory, clocks, durations, temp paths): mask or mock them in the spec;
   - a chip, banner or placeholder present in one render only: the spec captured before an async
     update settled, so wait for the specific element;
   - a few-pixel shift of whole regions: a real layout change in `main`, so review it as a
     regression and fix the product or re-baseline deliberately in a dedicated PR;
   - sub-pixel text wobble only: leave it to the filter.
4. **Fix the cause in the spec or product, then re-baseline once.** Never raise
   `SCREENSHOT_IGNORE_RATIO` to hide a recurring shot: it also hides real 1-2px regressions.
5. Say in the PR which shots were drift, what caused each, and what was fixed.

### Limiting simultaneous primary agent turns

Copse admits up to **four primary agent turns** at once per app process. Additional
turns wait in first-in, first-out order and show a waiting notice in the transcript.
Stop (including mobile Stop) cancels a queued turn without starting its provider.
Permission waits keep their slot; finishing, cancelling, or failing a turn releases it.
Queue waiting does not consume the agent's execution timeout.

Set `COPSE_MAX_ACTIVE_TURNS` before launching Copse to change the limit. For example,
`COPSE_MAX_ACTIVE_TURNS=2 make run` admits two turns. `0` disables admission limiting;
invalid values use the default of four. Restart the app after changing this variable.

The limit covers primary `runAgent` calls from the desktop, headless host, and ACP
server, including machine continuations. A nested call shares its parent's admission
to avoid deadlocking a parent that awaits its child. Internal subagents, standalone
reviews, shells, builds, tests, and retained idle ACP sessions are separate workloads.
This bounds simultaneous primary turns, not total processes or a hard RAM ceiling.
