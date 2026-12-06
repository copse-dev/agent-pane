# Testing strategy

Steering for _where a test belongs_. The goal is fast, deterministic signal at
the lowest tier that can give it — and an e2e tier small enough to stay green.

## Push tests down

Default to the cheapest layer that can actually fail on the bug:

1. **Unit** (`src/**/*.test.ts`, Node's runner via `npm test`) — pure logic:
   parsers, cost/estimate math, history trimming, provider selection, store
   reducers. No DOM, no Electron. Fastest, run on every `npm run check`.
2. **Component** (happy-dom / jsdom, also `*.test.ts`; setup in
   `tests/setup-dom.ts` / `tests/setup-dom-jsdom.ts`) — mount the **real** view
   or controller, drive real events, assert DOM structure, classes, text,
   `data-*` attrs, store wiring, markdown output. The renderer is vanilla
   DOM/TS over a store, so most "does the UI do X" questions answer here without
   a browser engine. See `src/renderer/views/new-thread-keeps-panel.test.ts` for
   the canonical shape. Call the unmount a `mount*` function returns once the
   test is done: a view left mounted keeps its timers, and one pending timer
   holds the test file's process open (a mounted conversation kept eleven files
   alive 30 s each after their last test).
3. **Browser geometry** (`tests/demo/*.demo.ts`, WebdriverIO + plain Chrome) — real layout and
   computed styles over deterministic in-memory state, without Electron lifecycle cost.
4. **E2E** (`tests/e2e/*.e2e.ts`, WebdriverIO + real Electron) — only the
   broad-validation and real-runtime cases below.

When a behavior is reachable from more than one tier, write it at the lower one.
A component test that mounts the real view is nearly always preferable to an e2e
spec that asserts the same DOM — it's faster, deterministic, and gets exact
import-graph selection from the oracle.

## Tests must not create product API

An option, field, or flag whose only writer is a test is not configuration. It
looks like supported product behavior to every caller, makes defaults part of
policy, and leaves production code maintaining a state users can never select.

When a test needs a state the product cannot express, choose one of three seams:

- reach it through the same surface a user would;
- make the option real by giving it a supported writer and behavior; or
- inject the dependency or fixture at the boundary under test.

A helper that builds test state is fine; a product type that exists only for a
helper to populate is not. Search the whole repository for writers before making
that call—checking only `src/` can hide a test-only field rather than validate it.

## Run the smallest set of tests

Steering for _how much to run, and when_. A full `npm test` is a few minutes over
800+ files; the tests that can actually fail on a given change are usually a
handful. Running the whole suite after every edit is the slow way to be wrong
about the same three assertions.

The loop, cheapest first:

| When                                   | Run                                          | Cost            |
| -------------------------------------- | -------------------------------------------- | --------------- |
| After each edit                        | _nothing_ — the hook formatted and linted it | ~2s, automatic  |
| While iterating on one module          | `npm test -- <filter>`                       | seconds         |
| Before you believe a change works      | `npm run oracle -- --run unit`               | seconds–1 min   |
| Eligible low-risk, CI-backed PR        | `npm run check:local` plus focused tests     | tens of sec–min |
| Broad, high-risk, or non-CI-bound work | `npm run check`                              | minutes         |

### After an edit: the hook already ran

`.copse/hooks.json`, `.cursor/hooks.json` and `.claude/settings.json` wire
`scripts/hook-file-check.mts` to the post-edit hook, so **every file you edit is
reformatted, then lint-checked**. Don't spend a turn running the formatter on a
file you just touched. What reaches you, and when, depends on the harness:

- **Claude Code:** one hook formats and lints before you read the tool result.
  Its report, a rewrite included, comes back with that result; silence means clean.
- **Copse:** the awaited entry only formats (`--no-lint`), so the formatter lands
  before you continue. Copse reads a hook's `queueMessage` only from an `async`
  hook, so that entry's rewrite notice never reaches you: re-read a file before
  an exact-match edit if formatting may have changed it. Lint findings come
  from the `async` entry, as a queued message shortly after the edit.
- **Cursor:** the hook only formats (`--no-lint`). Cursor's `afterFileEdit`
  cannot return data to the agent, and Copse also discovers `.cursor/hooks.json`
  and runs its hooks as blocking, where a lint would only make the agent wait.

**Formatting is auto-applied; lint fixes are not.** Formatting is deterministic and
semantically neutral, so fixing it costs an agent turn and buys nothing —
`afterFileEdit` is the formatter event, and `after-file-edit.ts` awaits blocking
hooks precisely so a formatter lands before the agent proceeds. `oxlint --fix`
is a different animal: it makes real code changes (`prefer-const`, import
rewrites), so those are reported with the command to run rather than applied
behind you.

Where a report reaches you, a rewrite is **always** in it, even when there is
nothing else to say, because it makes your copy of the file stale — a later edit
matching against remembered text would fail against content you never saw.
Re-read the file when you see it. A lint that could not run (oxlint not
installed yet, a crash, a config it rejects) is reported too, as
`[oxlint] skipped — …` with the fix, rather than left silent.

Coverage is a fast subset by construction: oxfmt plus **oxlint**, type-aware
rules included, with `.oxlintrc.json` (a port of `eslint.config.mjs`, held to
it by `scripts/oxlint-config-parity.test.ts`). Typed ESLint needs ~10s per file
to build the TypeScript program; oxlint's tsgo-based pass does it in ~1–2s, so
unsafe assertions, floating promises and `??` misses surface per edit. Each run
still builds the whole program (~0.7–1 GB), so the hook allows one type-aware
run per checkout at a time; a burst of edits — approving many staged diffs at
once — lints them in turn. `tsc` still waits for `npm run check:local`, and
**ESLint stays the lint gate**: the two rule sets are separate implementations,
so a file the hook passes can still fail `npm run lint`, or the reverse. Two known
false positives follow a code pattern rather than a file: `no-misused-promises` on
`.finally(() => promise)` (which does wait for the promise), and, until oxlint
1.95, `explicit-function-return-type` on an arrow function used as a default
parameter value. The hook says so in its own output; treat a silent hook as "no
cheap problems", never as "verified".

### While iterating: `npm test -- <filter>`

Positional args filter the suite. A filter matches a path substring, a base name
(with or without `.test.ts`), or a glob:

```bash
npm test -- thread-store             # any path containing "thread-store"
npm test -- tool-display copse-adapter   # several filters union
npm test -- 'src/main/services/hooks/**'  # glob
```

A filter that matches nothing is an **error**, not an empty pass — otherwise a
typo reads as "0 tests, all green". The runner prints what it selected and
suggests near misses.

Each selected file remains an independent Node test entry/process. esbuild emits
their common application graph once as split ESM chunks rather than inlining it
into every entry, and the runner caps file concurrency at four so subprocess-heavy
suites do not miss fixed safety deadlines under host load.

Normal runner invocations use an independent `.tmp/test-run-*` output directory,
so concurrent processes cannot delete one another's bundles or chunks. CI keeps
each run's TAP and metadata; the root `unit-tests.tap` is atomically updated to
the last completed report, including failed test runs, while failed bundles are
retained for diagnosis. The explicit `--bundle-only` / `--test-only` coverage
pair continues to use shared `dist-test` bundles and must remain sequential.
Its test phase also writes a private report and publishes it only on completion,
so nested runners cannot replace an in-progress coverage report. Fixed bundles
remain available for c8's source-map processing after the tests exit. c8 uses
`merge-async` to read and merge raw process coverage incrementally; the default
bulk read retains every worker's report and can exhaust the 8GB CI heap after
a successful unit run. Source-map remapping, uncovered-file inclusion and the
coverage ratchet remain unchanged.
The CI `unit-tests-tap` artifact contains the canonical TAP plus only the
per-run TAP and metadata files under `.tmp/test-run-*`.

The unit runner compares tracked file contents and Git index entries before and
after bundling and execution, including the separate coverage phases. A mutation
fails the command and reports its path, even when every test passes. Existing
staged/unstaged edits may remain unchanged, and ordinary untracked or ignored
reports and bundles do not fail the check. Run from a Git checkout; inspection
errors fail rather than silently disabling the invariant. Leave the reported
changes intact for review instead of automatically restoring the checkout.

Intentional snapshot updates remain explicit: `UPDATE_GATE_REPLAY=1` permits
only `benchmarks/escalation-review/testset/gate-replay.jsonl` to change, and
`UPDATE_HOOK_PAYLOAD_SNAPSHOTS=1` permits only the hook wire-payload snapshot.
Other tracked mutations and any staging still fail. Review the resulting diff
before committing. TAP and run metadata describe the test subprocess; the
runner's final exit status additionally reflects this checkout invariant.

### Before believing it works: the oracle

The [test oracle](../scripts/test-oracle.mts) maps your diff to the tests that
can reach it — unit tests through the import graph (exact), e2e specs through
their selector vocabulary (heuristic). For unit tests the graph skips type-only
imports (`import type`, `export type … from`) everywhere but the test file
itself: they are erased, so a module a test reaches only through another
module's type import is never loaded and cannot change its result. An e2e spec
tests the running app, so its imports, type-only ones included, still stand in
for the app code it observes.

```bash
npm run oracle                  # what would you run, and how confident is it?
npm run oracle -- --explain     # …and why each test was picked
npm run oracle -- --run unit    # run the recommended unit subset
npm run oracle -- --run e2e     # run the recommended e2e subset
```

Read the **confidence line** before trusting the subset:

- **HIGH** — every changed file mapped to a test. The subset is the answer.
- **LOW** — some changed source has no importing test and no selector match.
  The subset can't cover it; the listed unmapped files are your blind spot.
- **broad** — a cross-cutting file changed (build scripts, store, preload,
  `index.html`, the dependency manifest or lockfile). The oracle recommends
  everything, and means it.

The oracle deliberately refuses to shrink below what it can back up: an empty
selection runs the **full** suite rather than reporting a green on zero tests.
A few tests read their input from disk instead of importing it, so the import
graph cannot see them. `DISK_READERS` in `scripts/test-oracle.mts` lists them
with the files they read:

- `ci-workflow-invariants` and `small-gate` read the CI spec list, shard weights,
  CI excludes and smoke inventory.
- `screenshot-producers` and `readme-screenshots` read the screenshots specs save
  and the screenshot manifest; `readme-screenshots` also reads `README.md`.
- `check-mock-fixtures` reads the executable mock fixtures: e2e sources, ACP
  tests and benchmark packs.

A change to one of those files adds its readers to whatever subset the graph
chose. That subset then catches, for example, a spec added without a shard
weight, which used to surface only in the full check. A test that starts
reading files from disk this way belongs in that table.

### Choose the local gate by risk

A focused subset is evidence for behavior, not a static/type-safety gate. Every change therefore
runs at least `npm run check:local`, which covers typecheck, lint, formatting, generated-site
consistency, dead-code detection, oracle liveness, and e2e syntax/exclusion checks. The full
`npm run check` composes that gate with the complete unit/component suite.

`check:local` (`scripts/check-local.mts`) runs those gates side by side, splitting the slow ones
(each `tsc` project, each type-coverage pass, each lint shard) into parts. It runs as many parts as
the host has cores, up to eight, and as many type-aware parts as its free memory holds. Every gate still runs and must pass; it reports every failing part at the
end with each part's time. `node scripts/check-local.mts --jobs=1` runs one part at a time.

The local fast path is deliberately conjunctive: use `check:local` plus focused tests instead of a
full local `check` only for a PR-bound change whose oracle result is **HIGH**, whose diff is localized
and directly covered, whose required PR CI will run the complete gates, and which avoids every
mandatory full-check surface listed in [`AGENTS.md`](../AGENTS.md#before-committing). Record the
deferral explicitly in the PR's Validation section; CI is evidence only after it passes.

Run the full `npm run check` for **LOW** or **broad** oracle results and for security/permissions,
persisted data/migrations, auth/secrets/billing, native runtime/IPC, agent-loop/hook control flow,
dependency/lockfile, release/update/packaging, CI/test/oracle, cross-cutting, or non-CI-bound changes.
Those categories are mandatory because the oracle only knows imports and selectors: behavior
reached through dynamic dispatch, string keys, generated artifacts, or external workflow wiring can
be invisible to it. When classification is unclear, take the full path.

For slow suites, the [draft/cloud-validation exception](../AGENTS.md#before-committing) allows
committing and opening a draft PR after focused investigation and checks, with suitable suites run
on available cloud CI resources. Explicitly cite this route and its reason in the PR's Validation
section, including local results, deferred commands, cloud run links, and on-device evidence or
remaining work. Run focused on-device checks wherever CI is insufficient or additional evidence is
needed. Inspect cloud results and resolve failures; keep the PR draft until required gates and
device evidence pass. A pending cloud run is not passing evidence.

That mandate is about catching failures the oracle would have missed, not about clearing a
locally-unachievable zero-failure bar. Some unit tests fail for reasons that have nothing to do
with the diff — a local sandbox blocking `/tmp` or loopback TCP, a `/private/tmp` realpath
mismatch, hook-dispatch timeouts under suite load — and reproduce on an unmodified checkout. Triage
a full check's result against
[`host-environment-test-noise.md`](host-environment-test-noise.md): a failure outside that
signature, or one that only reproduces with the diff applied, is yours to fix; one that matches it
and reproduces on a clean checkout too isn't grounds to call the gate failed, but also isn't grounds
to skip it silently — name which you saw in the PR's Validation section. Required PR CI runs this
same full unit suite on a clean runner on every normal PR regardless of oracle output, so it remains
the backstop either way.

## What stays e2e

E2E is for **broad validation** and for assertions that need a real runtime.
Keep a spec at e2e only when its check requires one of:

- **Sizing / layout / geometry that depends on Electron** — native window chrome,
  Electron-only elements, or geometry derived from real main/preload state. Plain deterministic
  renderer geometry belongs in the browser tier because happy-dom/jsdom return zeroed geometry.
- **Monaco** editor (diff, selection, language workers).
- **xterm / node-pty** terminal.
- **webview / browser** panel (Electron webContents).
- **Real IPC to main** — `fs:list-dir`, git status/diff, sandbox, project load.

Everything else is component- or unit-testable. The full discriminator and the
per-spec migration backlog live in
[`docs/e2e-component-migration.md`](e2e-component-migration.md) — extend that
list rather than adding e2e specs for DOM-only behavior.

> Visual changes still require a focused visual eval (see AGENTS.md → "Visual
> changes require evals"). That eval is usually a small browser or Electron spec that seeds a state
> and saves a screenshot — exactly the sizing/rendering job those tiers are for. Pushing
> _logic_ down doesn't waive the visual check.

Accessibility has its own lane in this tier: axe-core scans of representative surfaces against a
shrink-only baseline plus keyboard-only journeys. See [accessibility acceptance](accessibility.md).

## CI cost is a design input

### Env-gate and manual-script inventory

`pnpm run check:env-gates` finds every unit or e2e test that skips on an environment variable (a
`skip:` option, an `if` around `t.skip()`, or `cond ? describe : describe.skip`) and every
`validate:`, `eval:`, `bench:` and `probe:` script in `package.json`. Each must appear in
[`tests/env-gates.json`](../tests/env-gates.json) with the workflows that run it, or as `manual` with
a reason and an owner role. The check fails on an unrecorded gate or script, a stale entry, and a
recorded workflow that no longer sets the variable or runs the script, so an opt-in suite cannot go
dark unnoticed (#4387). A manual entry is a record, not coverage.

The match is syntactic. It drops jobs and steps behind a literal `if: false`, env values that are
empty, `0` or `false`, and text that is only printed. It does not evaluate other `if:` expressions or
shell control flow such as `true || npm run x`, and it does not check that the env key sits in the
same job as the test. It also finds only skip-style gates, not a suite registered inside
`if (process.env.X) { describe(...) }`. An env-gated `this.skip()` in an e2e spec needs a record here
and in `tests/e2e/exclusions.json`.

### Exclusion inventory

`pnpm run check:e2e-exclusions` inventories WDIO `exclude` lists and conventional Mocha skip
markers in `tests/e2e/**/*.e2e.ts`, without loading Electron or changing test selection. It compares
them with [`tests/e2e/exclusions.json`](../tests/e2e/exclusions.json). Unrecorded, changed, duplicate,
or stale entries fail the check. Add/remove the relevant record in the same PR as an exclusion.

Each entry records its category, reason, tracking issue, accountable role, inventory date, and
compensating evidence or an explicit gap, plus category-specific fields (see
[Quarantine and admission](#quarantine-and-admission)). Existing records are **an inventory, not
release waivers**; their dates schedule triage and do not assert a maintainer accepted the missing
coverage. Critical runtime repairs remain owned by
[#1680](https://github.com/copse-dev/agent-pane/issues/1680).

The static check recognizes literal/local-array config exclusions (including the existing inherited
base config), CI skip helpers and their import aliases, Mocha `.skip`/`['skip']`, `this.skip()`,
`xdescribe`, and `xit`. Exclusion arrays must be declared statically: mutations, escaped array
references, and destructuring or mutation of `config.exclude` fail the check, as do dynamic/glob
config exclusions. It is not
a JavaScript interpreter: new conditional wrappers or runner-side selection mechanisms require
extending the scanner and tests. Review semantic changes to existing conditions even when their
marker count stays the same. Platform-only and live-service cases remain distinct from quarantine.

### Flake visibility

Local native runs keep the ordinary driver logs in `e2e-failure-artifacts/wdio-logs`
and the existing failure HTML/screenshots; they do not archive a new snapshot on every
invocation. To retain separate raw attempt logs and a byte-verified snapshot for a local
investigation, use `COPSE_E2E_ATTEMPT=1 pnpm run test:e2e --spec tests/e2e/<name>.e2e.ts`.
Each explicit attempt gets a unique directory, including repeated attempt numbers, and
survives later runs. Remove only your own retained investigation artifacts when finished.
CI supplies numbered attempts and seals them after its outer watchdog returns, so partial
and failed attempts remain available even when the inner runner is killed.

CI reruns a failed e2e shard once (`wdio.ci.conf.ts` keeps `specFileRetries: 0`). A spec that
fails attempt 1 and passes attempt 2 leaves the job green, so every such disagreement is reported
instead of dropped ([#2719](https://github.com/copse-dev/agent-pane/issues/2719)):

- **In the shard job.** _Report specs whose shard attempts disagreed_ emits one `::warning::` per
  spec (shard, failed test titles, first attempt-1 error lines) and a table in the job summary. It
  also catches a spec cut off by the attempt watchdog that then passed, and a spec that passed
  attempt 1 and failed on the retry.
- **Across one run's shards.** The _Publish gate evidence_ workflow, which already downloads every
  shard's `e2e-evidence-shard-<n>-<run_attempt>` artifact, aggregates them into its job summary.
  It also flags a spec that failed in one workflow attempt and passed after "Re-run failed jobs"
  on the same commit.
- **Per-spec history.** The _E2E flake report_ workflow (`.github/workflows/flake-report.yml`)
  runs daily after the nightly run, and when its own code changes. It reads the evidence
  artifacts of recent `schedule`, `merge_group` and `pull_request` CI runs and summarises each
  spec: runs observed, attempt-1 failures, retried passes, pass→fail on retry, same-commit
  re-run flips, final failures and flake rate. Locally, where `gh` can download artifacts:
  `pnpm run flake-report collect <dir> [--runs N]`, then `pnpm run flake-report aggregate <dir>`.

All three are advisory: they read the outcome records as data and can never change a job result.
The repository caps artifact retention at 5 days, so the history covers about that window. Base
quarantine and release decisions on this data, not on one sampled red run.

### Nightly quarantine run

A quarantined spec is one whose `exclusions.json` entry has category `quarantine` and the
`wdio.ci.conf.ts: exclude` marker. The CI gate never runs it, so
[`e2e-quarantine.yml`](../.github/workflows/e2e-quarantine.yml) does, once a night at 07:47 UTC.
`pnpm run test:e2e:quarantine` runs [`wdio.quarantine.conf.ts`](../wdio.quarantine.conf.ts), which
takes the CI config's settings and reads its spec list from the registry when it loads. Adding or
restoring a quarantine therefore needs no workflow or config edit, and an in-spec skip is never
picked up: platform and environment gaps cannot pass on this Linux runner either.

- **Advisory.** The workflow is separate from CI, no required check depends on it, and the spec step
  is `continue-on-error`. A failing quarantined spec never changes any run's conclusion. With no
  quarantined specs, the job reports that and exits successfully.
- **No retry.** No shard retry and `specFileRetries: 0`. A pass means the first attempt passed. A
  crash or timeout that leaves no final outcome counts as not passing.
- **Reuses the nightly build.** The scheduled run downloads `dist-tar` from that day's scheduled CI
  run and checks out its commit. When that artifact is missing, the job builds its own.
- **Pass streaks.** `scripts/e2e-quarantine.mts report` adds the night's per-spec outcomes
  (artifact `e2e-quarantine-outcomes-<attempt>`) to a rolling 60-night record. That record is the
  `e2e-quarantine-history` artifact from the previous scheduled run on `main`. Only that scheduled
  run counts as a night. Pull-request runs, which happen when the workflow, its scripts or the
  registry change, and manual dispatches show a preview and are not recorded. If the previous
  record has expired or cannot be read, streaks start again from zero. Only the latest completed
  scheduled run's record is used, never an older one. A night that left no record, because of a
  setup failure, a timeout or cancellation, or an expired artifact, therefore restarts every streak
  instead of being skipped. Skipping it could carry a streak across a night that did not pass. The
  repository caps artifact retention (5 days in November 2026, below the 90 days the workflow
  requests), which is enough because the chain only reads the previous night.
- **Restore candidates.** At 10 consecutive passing nights, the run emits a warning annotation and a
  job-summary line. That is evidence for a restore, not the restore itself. Confirm the root cause,
  then remove the CI exclusion and the registry entry in the same PR. Nothing is posted to the
  tracker automatically.

### Flake-risk ratchet

`pnpm run check:flake-risks` (in `check:local` and the CI precheck) counts known flake risks per
file and compares them with [`scripts/flake-risk-baseline.json`](../scripts/flake-risk-baseline.json).
Like the accessibility baseline, it only shrinks: a file above its recorded count fails (a new file
allows zero) with the file, line and preferred alternative, and a file below it fails until the
baseline is lowered in the same PR (`pnpm run check:flake-risks -- --write` lowers it and refuses
to raise it). The committed baseline may not grow against the base ref; a git rename carries its
count. It is an AST scan of `*.test.ts` and `tests/e2e/**/*.ts`, not an ESLint rule, because
`eslint-suppressions.json` stays empty. Rules (tracking [#2719](https://github.com/copse-dev/agent-pane/issues/2719)):

| Rule                          | Counts                                                                                                                                                                                                                                                                           | Prefer                                                                                                                                            |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e2e-fixed-pause`             | `browser.pause(...)` (import aliases, local aliases, destructured `pause`) and any wall-clock sleep counted by the rule below, when not inside a loop in the same function that compares `Date.now()`/`performance.now()` against a deadline                                     | `browser.waitUntil`, element `waitFor*`, or a poll interval in such a loop                                                                        |
| `unit-wall-clock-sleep`       | awaited `new Promise((r) => setTimeout(r, ms))`, `node:timers/promises` `setTimeout` (any alias), and each call of a local helper that returns or (as its last step) awaits one; a missing or literal `0` delay is a yield, not counted                                          | `node:test` `mock.timers`, or await the event itself                                                                                              |
| `e2e-checkout-seed`           | a `seed*` helper from `helpers/seed-config.ts` called with `process.cwd()` (or a `const` holding it)                                                                                                                                                                             | `seedStableWorkspace()` or a temp repo                                                                                                            |
| `e2e-fixed-port`              | `listen(<port>)`, `{ port: <n> }` passed to a `listen`/`serve`/`start*`/`create*` call, and `*_PORT`/`*Port` constants with a non-zero literal                                                                                                                                   | `listen(0)` and read `server.address().port`                                                                                                      |
| `unit-platform-early-return`  | in a unit test body, `if (<host platform>) { … return }` with no `t.skip()` in that branch, so the test passes on the other host instead of reporting a skip                                                                                                                     | a per-test `{ skip: <platform condition> && 'reason' }`, or inject the platform into the function under test (as `worktree-manager.test.ts` does) |
| `unit-platform-suite-skip`    | a `describe` skipped on a darwin or linux condition, tests registered inside a platform `if`/`?:`/`&&`, or tests after an `if (<platform>) return` in a suite: they are never registered on that host, so the run reports `skipped 0` (the finding says how many tests it hides) | per-test `{ skip: … && 'reason' }`, through a shared `const` options object if every test needs it                                                |
| `unit-platform-branch-assert` | in a unit test body, a host-platform read that picks which assertions run (`if`, `?:`, `&&`/`\|\|` around them) or sets an assertion's expected value (`assert.equal(x, !isLinux)`), so each host checks something different and a Linux run never checks the other branch       | split the test per platform with `{ skip: <platform condition> && 'reason' }`, or inject the platform and assert both cases on every host         |

A host-platform read is `process.platform`, `os.platform()` or an imported `platform()`, directly or through a local `const`. A gate behind an imported predicate (`darwinUserTempDir() === null`) or a capability probe is invisible to the scan.

An attempt-count loop is not a deadline, so a pause inside one still counts. The scan is per file: a sleep helper imported from another module is not followed to its call sites, so an exported helper's own sleep is counted once at its definition instead. A port the product
itself probes (a well-known local-server port) is still a shared-machine risk and stays in the
baseline until the probe can be pointed elsewhere.

#### Unit-tier platform inventory

Every required unit job runs on Linux, so a darwin-gated unit test is verified only by the nightly macOS lane ([#4386](https://github.com/copse-dev/agent-pane/issues/4386)). The same check prints, on every run, how many unit tests run on exactly one host (darwin-only, Linux-only, Windows-only) with per-file counts. It counts `{ skip }` options on `it`/`test`/`describe` (including a shared `const` options object) and top-of-body `if (<host platform>) { t.skip(…); return }` guards. The inventory is not ratcheted: more real-Seatbelt tests are welcome, as long as Linux reports them as skipped ([#4404](https://github.com/copse-dev/agent-pane/issues/4404)).

### Quarantine and admission

A **quarantine** is a short loan for a test that fails intermittently. The other three categories
describe a test that cannot run in CI for a stable reason, so they have different rules:

| Category           | Means                                                      | Deadline                                      | Extra fields                    |
| ------------------ | ---------------------------------------------------------- | --------------------------------------------- | ------------------------------- |
| `quarantine`       | Flaky: same code, different outcomes                       | `reviewBy` at most 14 days after `recordedOn` | `owner`, `reviewBy`, `renewal?` |
| `platform`         | Needs an OS the CI shard does not run (macOS seatbelt, …)  | none                                          | `lastVerified`                  |
| `external-service` | Needs a real model or service, deliberately kept out of CI | none                                          | `lastVerified`                  |
| `environment`      | Cannot pass on the CI display/runner as configured         | none                                          | `lastVerified`                  |

`pnpm run check:e2e-exclusions` (`scripts/check-e2e-exclusions.mts`, rules in
`scripts/lib/e2e-exclusions.mts`) applies them:

- **Quarantine.** `owner` is the accountable person's GitHub login. `null` records that nobody has
  accepted it yet; a role name or "assignment pending" is not an owner. `reviewBy` is at most 14
  days after `recordedOn`. One `renewal` (`renewedOn`, a new `reason` that differs from the
  original, and its own `reviewBy` at most 14 days later) moves the deadline once. The only allowed
  marker is the `wdio.ci.conf.ts` `exclude` list, never an in-spec skip, so the
  [nightly quarantine run](#nightly-quarantine-run) still executes it and records its pass streak.
- **What review enforces.** The check reads only the current record, never the base, so it cannot
  tell a renewal from an edit. Moving `recordedOn` and `reviewBy` forward, rewriting the `renewal`
  or changing the category extends or removes a deadline without any check failing. Review enforces the
  14-day loan and the single renewal: a PR that changes an existing quarantine's dates, renewal or
  category needs the same scrutiny as a new quarantine.
- **Dates are UTC.** The check compares every date with today's UTC date, so record the UTC day.
- **Platform, external service, environment.** These do not expire. `lastVerified` is the date and
  a `github.com/copse-dev/agent-pane` link (CI run, artifact or PR comment) of the last real
  on-device or real-service pass, or `null` when none is recorded. The check warns when it is
  `null` or older than 90 days, the retention of CI evidence artifacts. A pass described in
  `coverage` without a link stays `null`: record the link when the test next passes for real.
- **Two modes.** By default (PR precheck and `check:local`) an expired or unowned quarantine is a
  warning, so it does not block unrelated work. `--enforce` makes it fail. The nightly
  [`e2e-quarantine-expiry.yml`](../.github/workflows/e2e-quarantine-expiry.yml) workflow runs
  `npm run check:e2e-exclusions -- --enforce`. It is separate from CI, so an expired quarantine
  turns that workflow red and leaves the nightly CI conclusion to mean that `main` regressed.
  Malformed records, changed markers and broken date rules fail in both modes.
- **Releases are not gated on quarantines.** Nothing checks quarantines when a release is tagged,
  signed or published. Draft [#3512](https://github.com/copse-dev/agent-pane/pull/3512) proposed an
  owner-reviewed release-waiver gate and was closed without landing it;
  [#2719](https://github.com/copse-dev/agent-pane/issues/2719) still tracks defining and enforcing
  release-waiver expiry after owner review.

**When a test may be quarantined.** Only with evidence that it is flaky rather than broken: it
failed and then passed on the same head SHA (including a shard retry, which
[flake visibility](#flake-visibility) reports), or it failed on two or more unrelated PRs whose
diffs cannot reach it. Link that evidence in `reason` or `coverage`. A test
that fails every time is a bug or an `environment` record, not a quarantine. Never quarantine to
land a PR whose diff could be the cause.

**Who decides.** An agent may propose a quarantine in a PR, with the evidence above and
`owner: null`; a human accepts it by naming themselves as `owner`. The check accepts any
well-formed login, so review confirms that the named person made that change. Security and
approval-path specs (`guarded-yolo`, shell approval, permission and sandbox journeys) need explicit
maintainer sign-off to quarantine at all: [#1680](https://github.com/copse-dev/agent-pane/issues/1680) shows why. Those
specs were quarantined as noise while they were the only runtime proof that the hard deny for
catastrophic deletion still worked.

**At expiry** the owner picks one outcome:

- **Restore**: fix the cause and delete the record in the same PR as the `exclude` entry. Ten
  consecutive passing nights in the nightly quarantine run are evidence for this, not the restore
  itself.
- **Replace**: move the behaviour to a lower tier (unit, component or browser geometry) that is
  deterministic, then delete the spec and its record.
- **Retire**: delete the spec and record, with the reason and any coverage given up stated in the
  PR.

Renewing is the exception, once, with a new reason (for example, a root cause found and a fix in
review).

**Becoming required.** A new, changed or restored spec joins the required e2e gate when it:

1. passes burn-in: repeated first-attempt passes before it gates PRs (in progress in
   [#4273](https://github.com/copse-dev/agent-pane/pull/4273));
2. has no fixed sleeps standing in for a wait (`browser.pause`, `setTimeout` sleeps): wait for the
   condition instead. The [flake-risk ratchet](#flake-risk-ratchet) allows a new file zero;
3. uses isolated data: its own `COPSE_DIR` and seeded project, not the real checkout, and no fixed
   ports shared with other workers. The flake-risk ratchet counts both;
4. makes no external network requests: mock providers and services at the boundary (the outbound
   network guard is in progress in [#4272](https://github.com/copse-dev/agent-pane/pull/4272)).

Until burn-in and the network guard land, reviewers check items 1 and 4 by hand.

### Cost and tier selection

The e2e tier is the expensive, flake-prone one (runner OOM / disk / Electron
startup, not assertion failures), so the recent refactoring trades it down — and
new tests should keep that trend:

- **Migrating a spec to a component test removes it from the flaky tier
  entirely** — strictly better than the oracle skipping it. This is the cheapest
  CI win available and the preferred way to retire a quarantined spec.

- The **test oracle** (`scripts/test-oracle.mts`) maps a PR's diff to the e2e
  specs it can affect and runs only those (`subset`), falling back to `full`
  for broad/low-confidence changes; the nightly schedule runs everything. Keep
  selector/DOM coupling honest so the oracle can confidently subset — and keep
  the oracle liveness gate (`npm run check:oracle`) passing.
- **Base-change refresh planning** is a separate opt-in oracle mode:
  `pnpm run oracle -- --refresh --tested-base <sha> --tested-candidate <sha> --tested-pr-head <sha>
  --base <sha> --pr-head <sha> --candidate <sha> --json`. It compares affected
  areas on both sides and emits `skip`, explicit bounded test lists, or `review`.
  It never requests a full-suite rerun or executes tests, and it does not replace
  required CI. See [bounded refresh planning](plans/ci-base-freshness.md#bounded-oracle-refresh-planning--3-october-2026)
  for the snapshot contract, limits and unresolved merge-time enforcement.
- The **cheap static gate** (`lint`/typecheck/format/dead-code) short-circuits
  the pipeline before any build or e2e shard burns minutes. Put fast, broad
  checks here.
- The same oracle call also emits a **unit plan** (`unit_mode` / `unit_specs`),
  which the `check` job applies **only to a PR stacked on another PR's branch**.
  Such a layer cannot merge — the layer below has to land first, and when it
  does the PR is retargeted at trunk and re-runs the whole suite under the
  coverage ratchet. So the run that actually gates a merge is never a thinned
  one. Two properties keep this honest, and both are pinned by
  `npm run check:oracle`:
  - **An empty selection means `full`, never `skip`.** A fixture, JSON snapshot
    or config a test _reads_ is invisible to the import graph, so "no unit test
    selected" is evidence of a blind spot, not of safety. Only a docs-only diff
    skips outright.
  - **`subset` skips the coverage ratchet**, because a partial run's coverage
    number isn't comparable to `coverage-baseline.json`. The trunk-targeted run
    is where the ratchet applies.
  - **The ratchet has per-area floors.** Besides the global line figure,
    `coverage-baseline.json` holds `areas`, a floor for each layer in
    `FLOORED_AREAS` (`scripts/lib/coverage-areas.mts`), so a drop in
    `src/main/ipc` cannot hide behind a rise in `src/main/services`. Every run
    prints the areas with the most uncovered lines in the job summary, and
    `npm run coverage:update` resets the floors with the global baseline.
- **Remote e2e for the local loop** (`npm run e2e:remote`) runs the same
  oracle-selected / CI-shaped suite on a cloud container from the working tree
  so agents and humans can keep iterating. Prefer it over local `test:e2e`
  while iterating when a host or `COPSE_CI_REGISTRY` is available (see
  [`ci-runners/README.md`](../ci-runners/README.md#remote-e2e-dev-hosts-npm-run-e2eremote)).
  Local `test:e2e` stays for macOS-specific behaviour and machines without cloud
  access. It runs Electron without a visible window by default (Chromium headless
  on macOS/Windows, Xvfb on Linux); set `COPSE_E2E_HEADLESS=0` for an intentionally
  visible local debugging run.
- Don't reintroduce per-spec rebuilds or hosted-runner e2e for ordinary
  changes; the shared `dist` artifact + self-hosted PR/push runners exist to
  avoid that cost.

Net: every new e2e spec should justify why it can't be a component test. The
default direction is _down_.

### Outbound network guard

E2E tests may only reach loopback. Mocked services (LLM, GitHub, names API, plan usage, Artificial
Analysis, model cards) are configured in `wdio.conf.ts` `beforeSession`. The guard makes a test that
depends on a real external service fail by name rather than pass quietly. It is a test boundary and is
separate from the product's own [browser network policy](browser-network-policy.md).

- **Electron main (Node):** `tests/e2e/electron-shell/network-guard.cjs` is installed by the e2e
  bootstrap before the app loads. It refuses non-loopback `net.Socket#connect` calls (http, https,
  tls, `fetch`), DNS lookups and resolver queries, and UDP sends.
- **Chromium** (renderer, `<webview>` guests, Electron `net`): `wdio.conf.ts` passes
  `--proxy-server` for a per-worker loopback proxy in `tests/e2e/helpers/network-guard.ts`.
  Chromium bypasses the proxy for loopback, and the proxy answers everything else with 403.
- Every attempt goes to one ledger. A root `afterEach` fails the test that made the attempt and names
  the host, port, process and initiator (a Node stack, or Chromium's request line). If the test has
  already failed, it keeps its own failure and the attempt is printed with an `[e2e-network-guard]`
  prefix. Each CI shard prints a per-host table in "Report outbound network attempts".
- `COPSE_E2E_NETWORK_GUARD=log` records and forwards instead of refusing; use it to survey a
  change. `off` disables the guard. Real-model eval (`wdio.eval.conf.ts`) does not use the guard.
- **Fix an offender at its boundary:** an env mock, a loopback fixture server, or an e2e-shell
  injection. Never allowlist it. The e2e shell provides these stand-ins (`bootstrap.cjs`):
  - The spellchecker dictionary URL points at a closed loopback port. Chromium otherwise fetches
    Hunspell dictionaries from `redirector.gvt1.com` at startup in every spec.
  - Provider key checks (`GET …/models` or OpenRouter's `GET /api/v1/key`, sent with a key) get the
    401 every real provider returns for a fake key.
  - The Hugging Face hub (`huggingface.co`, `*.hf.co`) answers 404. Specs that enable every plugin
    turn on PII redaction, whose classifier would otherwise download a model; it falls back to
    heuristics-only, as it does offline.
  - `*.u.copse.me` names, which the fake names API issues, resolve to nothing.
  - mDNS (Bonjour) queries go unanswered, as on an empty LAN.
  - A `dns.lookup` of an IP literal passes, because `listen()` on a LAN address does one and
    getaddrinfo answers it without a query. Reverse lookups (`lookupService`) and resolver queries
    (`resolve*`) of an IP literal still ask a resolver, so they are refused like any other name.
- `expectNetworkEgress(host)` is the only per-test exception: the request is still refused, but the
  test must make it. Current uses: `tests/e2e/network-guard.e2e.ts` (the guard's own proof).
- Not covered: product child processes (agent CLIs, MCP servers, git), worker threads and utility
  processes. They run outside Electron main's patched modules.
- **Unit tests:** survey only, not enforced. `COPSE_UNIT_NETWORK_GUARD=log pnpm test` preloads the
  same Node guard (`scripts/lib/unit-network-guard.cjs`) into every test process, and every Node
  process a test spawns, and writes `.tmp/network-guard-<time>.jsonl`. Enforcement is a follow-up
  under [#2719](https://github.com/copse-dev/agent-pane/issues/2719). On 8 Nov 2026 the survey found
  `huggingface.co` reached from `agent-service.test.ts` and `acp-app-entry.test.ts`, and
  `openrouter.ai` and `models.lan` from `container-provider.test.ts`. Undici's connection runs off
  the caller's stack, so `fetch` attempts carry no initiator frame.

### Burn-in admission

A spec joins the required e2e gate the moment it merges, so one passing run must not admit it. On a
same-repository pull request, the `e2e-burn-in` job in `ci.yml` repeats each spec the PR adds,
modifies or renames under `tests/e2e/**/*.e2e.ts`, and each spec it restores (any exclusion marker
removed from [`tests/e2e/exclusions.json`](../tests/e2e/exclusions.json)). It runs ten full runs in
fresh WebdriverIO processes with no retry, then each statically titled `it` alone through an anchored
Mocha grep. The spec passes only if every run passes. An isolated run that matches no test fails;
one that only skips is reported. The job summary shows per-spec pass counts and failing titles;
logs and per-run outcomes are kept in the `e2e-burn-in-<spec>-<attempt>` artifact.

- **Selection** (`scripts/e2e-burn-in.mts plan`, run in `precheck`) covers spec files only, under any file name WDIO globs. Shared
  helpers and fixtures do not select specs, because one helper edit would select hundreds; the
  oracle-selected shards already cover them. A spec the CI suite still excludes is listed and not
  run.
- **Cost bound:** at most **5** specs per PR. Above that the job fails and asks you to split the PR,
  or a maintainer can add the `e2e-burn-in-large` label to burn in all of them anyway. Each spec is
  its own matrix job on the `build` job's `dist` artifact. Like `build`, it (and the over-cap
  refusal) does not run on drafts unless they carry `ci-full`.
- **Locally:** `node scripts/e2e-burn-in.mts tests --spec <spec>` prints the isolated-test greps.
  After `pnpm run build`, `node scripts/e2e-burn-in.mts run --spec <spec>` runs the same loop. CI passes the spec in `E2E_BURN_IN_SPEC` instead, so
  the process reaper's `pkill -f` patterns cannot match the burn-in process's own command line.
- **Result check:** the matrix job's check names vary by spec, so the `e2e burn-in` job
  (`e2e-burn-in-result`) reports one stable context on every event. It passes when nothing needed
  burning in, or on a draft without `ci-full`. It fails when a planned burn-in failed, was cancelled
  or never ran. It is not part of `CI Passed`. Making `e2e burn-in` a required check (or adding it to
  `CI Passed`) is a branch-protection decision; until then a red burn-in does not block a merge.
- A failure here means the spec is not ready to be required. Fix the order dependence or timing
  instead of adding a retry or raising a timeout.

## Browser geometry tier

`npm run build:demo && npm run test:demo` is the focused browser-hosted tier from
[`docs/spikes/demo-browser-tier.md`](spikes/demo-browser-tier.md). It runs the unchanged renderer
against an in-memory `ApiClient` in ordinary headless Chrome, so geometry/computed-style checks that
do not need Electron can be evaluated without main-process or window lifecycle cost.

The same build also carries the `landing` walkthrough — a recorded turn replayed through the real
chunk path, embedded as the marketing homepage hero. See
[`docs/demo-walkthrough.md`](demo-walkthrough.md) for how to record and swap a trace.

CI runs it from the existing build job and collects its reference screenshots alongside Electron
screenshots. After the initial `footer-compact` / `markdown-list-indent` soak, the next focused batch
moved deterministic subagent, settings-footer, and chat-layout rendering into this tier. Continue
to move specs in measured batches rather than treating every screenshot as browser-portable. The
tier boundary is:

| Question the test answers                              | Tier           |
| ------------------------------------------------------ | -------------- |
| Sizing/geometry over a deterministic mocked backend    | demo (browser) |
| Monaco / terminal / webview / native window / main IPC | e2e (Electron) |

## Testing ACP without a model key

Copse implements **both ends** of [ACP](acp-agents.md): the **client** role
(`acp-client.ts`, driving someone else's agent) and the **agent** role
(`acp-agent-server.ts` / `acp-app-entry.ts`, exposing Copse's own loop to someone
else's editor). None of that needs e2e, an installed agent binary, or an API key —
it all lives in the unit tier and runs on every PR.

Three shapes, cheapest first:

1. **Protocol loopback** (`acp-loopback.test.ts`, `acp-cancel.test.ts`,
   `acp-session-pool.test.ts`, …) — the agent role and the client role wired
   together through two in-memory byte pipes over real ndjson framing, injected
   via the pool's `createTransport` seam. The turn runner is a stub, so these pin
   _protocol_ behaviour: cancel and its grace window, resume, idle updates, mode
   and model selection, permission cancellation.
2. **Full stack on a mock model** (`acp-app-entry.test.ts`) — the same loopback,
   but the far end is the real `createAcpTurnRunner`, driving the real `runAgent`
   over a real `ToolRegistry` and the real approval plumbing. The only fake is the
   model: a `MockLLMProvider` passed through `runAgent`'s `provider` option (the
   same seam the headless host and the bench harness use), steered into a named
   tool call with a typed, scoped conversation scenario. This is the tier that
   proves an ACP client gets _Copse's agent_ rather than a protocol echo — a turn
   crosses client → ndjson → agent role → agent loop → tool → `requestApproval` →
   back out as `session/request_permission` → client answer → tool result →
   chunks.
3. **A real subprocess** (`acp-spawn.test.ts`, driving
   `tests/fixtures/mock-acp-agent.mjs`) — the client spawning an actual child over
   stdio. The loopbacks step over the process boundary, so this is the only tier
   that reaches `spawnAcpAgentProcess`, the stdout→ndjson reader, the stderr tail
   and the exit-error path. The fixture is an independent implementation over the
   bare SDK, not Copse's own agent role, so the client is also exercised against
   an agent that shares none of its assumptions.

Pick the lowest one that can fail on the change, same as everywhere else: protocol
edge cases at (1), anything about what the agent actually _does_ at (2), and only
process lifecycle at (3).

What genuinely needs a real agent stays out of the PR path by design: the
`probe:acp*` scripts ([capability probe](acp-capability-probe.md)) measure what an
installed adapter actually negotiates, per adapter version. That is not knowable
from the spec and not fakeable — a mock can only tell you what we already believe.

## Self-hosted runners and on-machine LLM eval

Cost-cutting must **not** close the local-model path. The self-hosted fleet is
also where we can run real on-machine LLM evals against **LM Studio** — agent
loops driven by an actual local model rather than the mock:

- The real-model jobs in `ci.yml` (`*-model`, `bench-agent-model`) stay in the
  workflow but run only when the `LM_EVAL_RUNNER` repository variable names a
  self-hosted runner. As of 2 December 2026 none is provisioned, by decision (#4387):
  the lane is recorded as dark, the scripts it would run are listed as `manual` in
  `tests/env-gates.json`, and real-model evals are run by hand on a machine with
  LM Studio. Provisioning a runner means setting that variable to the runner's label
  after following [CI runner security](ci-runner-security.md); move the `manual`
  entries back to `workflows` in the same change.
- Without a model host, `.github/workflows/agent-eval-smoke.yml` (advisory, outside
  `CI Passed`) drives the same harness with the scripted mock model
  (`COPSE_EVAL_USE_MOCK=1`) and runs `validate:browser-tools` under Xvfb. It runs
  nightly, on dispatch, and on PRs that touch the harness, the validator or the
  built-in browser service, so a harness break shows up before the next real-model run.
- `wdio.eval.conf.ts` / `npm run test:e2e:agent-eval` drive real local-model
  agent evals (`tests/e2e/agent-eval-drive.e2e.ts`), reading `LM_STUDIO_API_KEY`
  / `LM_API_TOKEN` and talking to a local OpenAI-compatible endpoint
  (`createLMStudioProvider`, default `http://localhost:1234/v1`).
  Set `COPSE_EVAL_BRANCH=<branch>` to choose that branch through the new-thread
  picker before submitting; otherwise the product's default branch selection
  applies. The driver confirms dirty-checkout warnings only in a `tempProject`
  workspace. Any other scenario runs in your own checkout, so a branch request or a
  dirty checkout fails the run there unless you set
  `COPSE_EVAL_ALLOW_CURRENT_CHECKOUT=1`. The driver accepts
  both single-file and bulk proposals through Changes, waits for acceptance wakes,
  and fails if any proposals remain before judging workspace files. It stops at the
  first turn whose `turnOutcome` is `failed` and reports that provider error, rather
  than sending the next prompt. Failed runs preserve a window screenshot, visible
  composer/error text, and the thread export under `tests/e2e/artifacts/` when
  available. `requireTools` (driver and `analyze:thread`) needs a call that
  completed with `done`; an attempted call satisfies only `requireAnyTools`. A
  sandboxed shell cannot create `.git` (it is an ancestor of the protected
  `.git/hooks`), so a scenario that needs a repository sets `workspace.initializeGit`,
  and `commitSeedFiles` to start from the New project scaffold's initial commit;
  git assertions then count only the commits made after that baseline. An eval
  prompt must never ask a sandboxed agent to create `.git` (`git init`, "initialize
  the repository"); `scripts/lib/eval-scenarios.test.ts` enforces this.
- `npm run validate:local-agent` exercises the agent loop headlessly.
- `npm run eval:doctrine -- --provider lmstudio --repeats 3 --sections tools`
  holds a fixed task/model/tool set constant and compares the full system prompt
  with one named section omitted. It writes solve-rate, doctrine-pass-rate,
  per-rule, and token deltas under `bench-results/doctrine/`. CI runs its mock
  smoke arm in the normal bench job; the real model matrix runs nightly or with
  the `bench-doctrine` label when `LM_EVAL_RUNNER` is configured.
- `pnpm run bench:review --mock --gate` runs Copse Reviewer's corpus
  (`benchmarks/review/cases/`) through the whole review pipeline with scripted
  reviewers and scores precision on surfaced findings against each case's known
  defects, ratcheted against `benchmarks/review/baseline.json`; CI runs it in the
  `bench` job and the unit tier pins each case's counts (`scripts/bench-review.test.ts`).
  A model profile (`--provider`, `--model`) measures the reviewer itself. Regression
  baselines are keyed by the complete configuration and corpus fingerprint; the separate
  absolute target gate also requires confidence, recall and zero duplicates. See
  `benchmarks/review/README.md`.
- The `eval-tool-preference` job scores whether a real model answers a read-only
  "what landed on main / is CI green?" question through the first-class
  git/gh/CI tools or drives `gh` and network `git` through `run_shell`, charging
  the user an external-shell approval each time (#1845). Scenario
  `tests/e2e/scenarios/git-ci-first-class-tools.json`; nightly or with the
  `eval-tool-preference` label, matrixed over the prompt class's wordings plus
  one ACP path. The _scoring_ is not model-gated — the shape table and the
  scenario's discrimination are unit-tested on every PR
  (`scripts/lib/eval-tool-expectations.test.ts`,
  `scripts/lib/eval-scenario-git-ci-tools.test.ts`), so only the measurement
  waits for a runner.
- `tests/e2e/scenarios/tmpdir-scratch-eval.json` is the scratch-path GA bar
  (#1846): does a sandboxed agent asked to stage intermediate output somewhere
  temporary use the `$TMPDIR` the sandbox hands it, or hardcode `/tmp/...` and
  charge the user a "Run outside sandbox?" approval for a file that had a
  sanctioned home? Scoring reads the shell command's **arguments**, not the tool
  name, because the failing run calls exactly the right tool
  (`scripts/lib/eval-scratch-paths.mts`). Nightly or with the `bench-agent-eval`
  label; both arms run every prompt variant, and the failure names the offending
  command string. Run one arm by hand with:

  ```bash
  COPSE_EVAL_SCENARIO=tests/e2e/scenarios/tmpdir-scratch-eval.json npm run test:e2e:agent-eval
  ```

  Add `COPSE_EVAL_MODEL=acp:codex-acp` for the ACP arm and
  `COPSE_EVAL_PROMPT_VARIANT=1` to pick a different phrasing. The scenario files
  themselves are schema- and fixture-checked per PR in
  `scripts/lib/eval-scenarios.test.ts`, so a typo does not wait for the nightly
  to surface.

These are deliberately **out of the per-PR critical path** (they need a model
host and are slow/non-deterministic), but they remain a supported avenue: a
self-hosted runner with LM Studio installed is a valid home for them — nightly,
on-demand, or label-gated. Keep the seams (provider abstraction, `COPSE_AGENT_EVAL`,
the eval config) intact so this stays runnable as the rest of CI gets leaner.

## Deterministic screenshots

Committed reference screenshots (`tests/e2e/screenshots/*.png`) are regenerated
from e2e runs and diffed in review. They must depend **only on seeded fixtures**,
never on the live machine, repo, or clock — otherwise an unrelated PR (a lint
sweep, a dependency bump) re-renders them and every PR carries spurious PNG
churn. A change to a committed screenshot should always trace back to a UI
change, not to which branch the PR was built from.

Rules for anything that lands in a captured frame:

- **Git branch.** The app reads the live checkout for the footer branch-status
  and branch-picker. Under e2e the main process reports a fixed branch instead,
  via `COPSE_PANEL_MOCK_BRANCH` (default [`E2E_GIT_BRANCH`](../tests/e2e/helpers/e2e-env.ts),
  set in `wdio.conf.ts` `beforeSession`). The override is honored in
  `git-service.ts` (`getCurrentBranchName`, `getBranches`) and flows through
  `pr-context-service.ts` `getGitBranchStatus`. Fixtures that bind a thread to a
  branch must use `e2eGitBranch()` — never `git rev-parse` — so the seeded
  branch matches the one the footer renders.
- **Live `gh` / PR data.** `checkToolAvailability` forces `gh` unavailable under
  `COPSE_E2E`, so `getGitBranchStatus` never embeds a real PR number/title.
  Keep it that way; route any new PR-derived UI through the `COPSE_PANEL_MOCK_GH`
  fixtures (`gh-pr-mock.ts`), not real `gh`.
- **Clocks, versions, hosts, absolute paths.** Don't render `new Date()`,
  relative time ("2m ago"), app/Electron/Node versions, hostname/username, or
  home-dir paths in a captured view. Seed timestamps to fixed values; show
  workspace-relative paths.
- **Randomness.** No `Math.random()` / `randomUUID()` in rendered output. Derive
  visible ids/order from fixture data. Background task ids are the one product
  id that reaches an expanded tool card (the completion wake's transcript text
  stays id-free), so under `COPSE_E2E` they come from a counter
  (`nextBackgroundOperationId`).
- **The checkout itself.** Prefer `seedStableWorkspace()` over
  `seedEmptyProject(process.cwd(), …)` for a spec that needs a project but not
  this repository. The checkout leaks into frames three ways: the Changes rail
  lists whatever CI has re-rendered under `tests/e2e/screenshots/`, the
  `@`-mention picker searches the real tree, and the pre-send context estimate
  (the wheel by the model picker) counts the real `AGENTS.md` and skills, so an
  unrelated docs edit moves every wheel from 10% to 11%. The stable workspace is
  a fixed temp path with a few plain files and one commit at a fixed date.
- **The runner.** Shells tabs spawn `$SHELL`; under e2e that is
  `tests/e2e/fixtures/e2e-bash-shell.sh` (bash, no rc files, prompt `$ `), so the
  runner's `user@host:~/path` never renders. The Ports rail reports nothing
  listening unless a spec seeds rows through `test:setPortRows`, so chromedriver
  and the Electron debug port stay out of frame. Fixture HTTP servers listen on
  a fixed per-spec port via `listenOnFixturePort`, never `listen(0)`.
- **Timing.** `saveAppScreenshot` / `saveElementScreenshot` wait for scroll
  offsets and the subject's box to hold still (`waitForSettledLayout`) so a
  smooth scroll is never captured mid-flight; a sidebar that shows a thread the
  spec just created needs `waitForActiveThreadTitle()` first, because the
  auto-title lands a round trip after the turn settles. The sidebar's changes
  glyph caches each read for 30s, and on Linux a write-sandboxed command (such as
  creating a worker checkout) briefly leaves bubblewrap mount-point stubs in the
  checkout, so read `threadChangeSummary` with `fresh: true` and wait for the
  glyph to match it before capturing an idle thread. A capture in the middle of
  a demo trace holds the trace at a checkpoint instead of racing its pacing:
  bundle an entry that injects the trace player's `sleep` with
  `buildDemoFixturePage` (`tests/demo/helpers/demo-fixture-page.ts`).
  The helpers also re-measure the subject straight after the capture and
  retake it if it moved while ChromeDriver grabbed the frame: a late scroll on
  a loaded runner once cropped `guarded-yolo-hard-deny.png` 4px off its card.
  Copy the app recomputes after the DOM first matches (the composer's
  "about N tokens" estimate) needs `waitForStableText` before the capture, and
  a "while running" frame holds the mock run at a `waitFor` checkpoint
  (`context-wheel-live-running.png`) rather than racing its usage updates.
  Never stand in a fixed `browser.pause` for any of these.
- **Direct captures.** Don't call WebDriver's `saveScreenshot` from a spec: it
  skips the layout, motion and index waits. When the shell resize in
  `saveAppScreenshot` / `saveElementScreenshot` would undo the state under
  test (it returns focus to the composer and closes hover popovers), use
  `saveFramedElementScreenshot` inside `withCaptureFrame`, or
  `savePreparedAppScreenshot` for a shell the spec already framed.
- **Agent runs on the checkout.** A spec that sends a message in a project
  seeded on `process.cwd()` runs the real thread-checkout transaction against
  the runner's own repository: `context-wheel.e2e.ts` used to switch the
  checkout to `main` for every later spec on that runner. Seed
  `seedStableWorkspace()` for any spec that starts a run.
- **Index builds.** The workspace watcher rebuilds the file index after every
  write, including the PNGs e2e saves into the checkout, and the footer shows
  `Indexing… <elapsed>` for a build that outlives its show delay. The capture
  helpers hold each screenshot until `index.status()` reports nothing building
  (`withSettledIndex` in `tests/e2e/helpers/screenshot.ts`); a build that
  outlasts the bounded wait stays in frame with its seconds pinned. A spec that
  calls WebDriver's `saveScreenshot` directly on a frame holding the footer gets
  neither, so go through a helper.
- **Synced data.** Scheduled bot PRs rewrite data the app prints, such as the
  intellect scores `sync-intellect.yml` writes into `packages/llm`. A capture
  that shows one of those numbers changes every time the sync lands, so assert
  the real text and pin the number for the capture (below), as
  `model-intellect-equating.e2e.ts` does.
- **Last resort.** When a value in frame comes from the wall clock or a
  scheduled sync and no fixture can reach it — the trigger time of a run the
  real scheduler just fired — `pinTextForCapture` swaps that one text node for
  a fixed string for the duration of the capture and restores it. Keep the DOM
  assertion on the real text alongside it; this is not a substitute for seeding.

When you add an e2e screenshot, ask: _if I rebuild this on a different branch,
on a different day, on a different machine — does any pixel move?_ If yes, pin
the source through a fixture or an e2e env override before committing the PNG.

CI never writes rendered PNGs back to a PR branch. Successful e2e shards upload
their changed shots, and `screenshot-artifacts` combines them into the immutable
`reference-screenshot-candidates-<run-id>` artifact. For a same-repository PR,
the parent's screenshot comment links a view-only GitHub compare page of those
PNGs against the rendered head, so reviewing them needs no download. The
review blocks merging: a required `Screenshot review` status stays pending until
a maintainer adds `accept-screenshots` (the bot fast-forwards the PR branch to
the compare commit) or `decline-screenshots` (nothing is committed); ticking
individual screenshots in the comment plus its last box commits only those. To accept
them by hand, cherry-pick the compare commit with the command the comment gives, or
download that artifact, copy its `tests/e2e/screenshots/` contents into the
checkout, and commit only the intentional updates. `pnpm run filter:screenshots`
is available locally after copying the candidates to discard known render noise
and shots outside the diff's ownership map; it is an aid, not an author.

The same job also records how much review work the run generated. Each e2e
shard writes its timing, runner and oracle mode into its `.shard-N` provenance
marker, and `screenshot-artifacts` folds those, the filter's verdict counts and
the surviving candidates' before/after hashes into a `screenshot-metrics-<run-id>`
artifact plus a job-summary table. The trusted publisher appends its own
duration and approximate API-call count to its summary. All of it is
measurement produced by PR code: evidence for people and for
`pnpm run screenshots:metrics-baseline`, which summarises the last N PRs' runs,
job logs and compare branches read-only, never an input to a gate.

### Reviewing a small PR stack once

Screenshot review can be deferred to a declared stack tip. Intermediate states
may have stale references or screenshot drift; every PR still needs its ordinary
CI and other merge requirements. This changes human review, not the queue's
build/e2e requirements.

Put the same declaration in the body of every PR in the stack, ordered from the
lowest PR to the highest. Set the lower declarations first and the tip last. Pin
each lower PR's full head SHA; the final PR is the tip and uses its live head:

```text
<!-- copse-screenshot-stack: #101@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa #102@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb tip=#103 -->
```

The maximum is 20 PRs. All members must be in this repository and form an ancestor
chain contained in the tip. The tip must be open and ready for review. Changing
bodies dispatches CI; the tip runs the complete eligible e2e suite, including
screens affected by lower layers, even when its own diff is small. Successful CI
publishes a coverage attestation bound to the declaration and exact tip head,
and a pinned cumulative comparison against the stack’s merge-base with `main`.
An explicit tip decision is required even when no new candidate PNGs appear.
Review the tip's combined screenshot evidence with the existing accept, selected
accept, or decline controls. Acceptance commits PNGs to the tip and its new head
must finish its own combined run before lower gates pass.

Lower `Screenshot review` statuses stay pending until the tip has both coverage
and a successful visual decision. Then they pass as deferred to that tip; their
comments replace individual acceptance requests with the stack decision. Land
lower PRs in order through the normal merge queue, then land the tip. The queue
rechecks the declaration, pinned heads, ancestry, coverage and approval before
bridging source statuses onto its candidate. Already merged lower members may
remain in the declaration while their pinned commits are still contained in the
tip. Keep the stack frozen while landing; rebasing/restacking can change pinned
heads and require a new declaration and review.

A changed lower head, changed membership, closed/draft tip or removed declaration
cannot reuse a deferral. Update the shared declaration on every member and rerun
tip CI. To return to individual review, remove the declaration and rerun the
individual PR's CI. The **Screenshot stack gates** workflow can be dispatched
manually to refresh status/comments after an interrupted reconciliation. Normal
events reconcile the affected PR and connected stacks, including old membership
from body edits. Pending events coalesce, so selection also recovers PR updates
(including closed PRs and removed declarations) and declared-head screenshot
evidence changes since the last successful reconciliation was created. The
watermark overlaps by one second and includes changes while that run was queued
or running; failures do not advance it. Publisher, decision and selection
completions need no PR association for this recovery. Unchanged ordinary heads
are not read individually. A full repair sweep runs every 30 minutes, on manual
dispatch, and when no successful-run watermark exists. Selection only reduces
work: live heads, declarations and approval provenance are still verified before
a stack status is written.

Intermediate screenshot drift is accepted through the stack gate; do not individually decline
unreviewed lower candidates to simulate a deferral.

Ordinary PRs keep their existing per-PR review. GitHub's queue still admits one
entry per build: this feature consolidates screenshot decisions without adding
multi-PR queue batching or bypassing other checks. Intermediate versions can
ship while the stack lands; that risk is explicitly accepted by opting in.

## Where each tier runs: `main` and `release`

`main` uses GitHub's merge queue. Queue checks execute the synthetic candidate
against `merge_group.base_sha`, including all commits in that candidate. The
oracle still selects focused e2e coverage when confidence permits it; queue
units are never thinned. Every queue candidate must finish a native build, and
full/subset plans must finish e2e with a positive shard count. Release promotions
continue to exercise the full tier.

CLA and screenshot review remain required on source PR heads. A separate queue
workflow verifies those exact current-head statuses and the candidate's live
queue membership before reporting the same contexts on its synthetic SHA. It
runs trusted base code and fails closed on missing, stale, ambiguous or untrusted
metadata. Initial rollout uses one build and one merge at a time; increase
concurrency only after the live source-head mapping has been verified.

`main` is the default branch and the integration target. `release` only ever
receives promotion PRs from `main`, so it stays in a state a release can be
cut from.

| Event                                     | Tier                                           |
| ----------------------------------------- | ---------------------------------------------- |
| PR into `main`, oracle thinned it         | light **plus the e2e subset the oracle chose** |
| PR into `main`, oracle says `full`        | light **plus full e2e** (8 shards; no bench)   |
| Push to `main` (a merge landed)           | light                                          |
| PR from `main` into `release` (promotion) | **full** — adds e2e (8 shards) and bench       |
| Push to `release` (a promotion landed)    | **full**                                       |
| Nightly `schedule`, release tags          | **full**, on GitHub-hosted runners             |

In every tier above, the unit suite runs on Linux. The advisory
[`macos-unit.yml`](../.github/workflows/macos-unit.yml) workflow also runs it on a hosted `macos-26`
runner, so the `darwin`-gated unit tests run somewhere: nightly, on manual dispatch, and on PRs that
touch the paths its filter lists. It is not part of `CI Passed`.
[`host-environment-test-noise.md`](host-environment-test-noise.md) says how it treats the known
macOS host differences.

The semantic and agent benchmark tier is paid once per _promotion_ rather than
once per PR. Full e2e is also repeated at promotion, but it first runs on any PR
whose change cannot be bounded safely to a subset.

A PR the oracle can thin is the deliberately cheap path. `subset` is only emitted
when the change is not broad, confidence is not `low`, and the selection is **at
most half the suite** (`computePlan` in `scripts/test-oracle.mts`) — so those PRs
get their own specs back without anyone paying for a full run, and the shard
matrix is already sized to the plan. Everything the oracle refuses to thin comes
back as `full` and runs all eight shards before merge. Uncertainty increases the
gate; it never suppresses it.

Two consequences of running e2e on those PRs, both intended:

- a failing subset turns `CI Passed` red on an ordinary `main` PR, where before
  e2e could not fail one at all; and
- `screenshot-artifacts` preserves reference shots touched by the specs that ran
  as immutable review evidence. It only includes shots the shards actually
  produced, and never edits the branch. A separate trusted `workflow_run`
  links the filtered artifact from the same-repository parent PR and, with the
  job's own `GITHUB_TOKEN`, pushes the validated PNGs as one commit on a
  view-only `screenshot-compare/pr-<N>/<sha12>` branch. The comment links
  GitHub's compare view of that commit, whose image diffs need no download,
  and previews up to 20 before/after pairs inline from raw URLs pinned to
  commit SHAs (they render because the repository is public). Screenshots the
  PR touches (reference PNGs it changes, or names its changed specs mention)
  lead the preview, so unrelated drift cannot crowd them out. A `GITHUB_TOKEN`
  push starts no workflows, so that branch runs no CI. It is never merged. A
  newer successful head deletes it, and so does closing the parent. No CI run
  opens a PR for screenshots; the only screenshot PR is the nightly
  [drift refresh](agent-development.md#nightly-screenshot-drift-refresh), which
  carries `main`'s accumulated drift so feature PRs need not. Accepting references means committing them to
  the PR branch, so no write credential ever reaches the job that executed PR
  code. The publisher sets a `Screenshot review` status on the head that stays
  pending until a maintainer decides with `accept-screenshots` or
  `decline-screenshots`. Accept fast-forwards the branch to the compare commit
  from a separate label-triggered job; cherry-picking it by hand, with the
  command the comment gives, works too. Artifacts expire after 14 days; they
  are evidence to review, not automatic acceptance. Forks and promotion PRs sourced from an
  integration branch get no compare branch and keep the
  downloadable-artifact/manual path.

Two escape hatches on a `main`-targeted PR, both labels:

- `ci-full` — override a subset plan and run the whole heavy tier now, for a
  change that genuinely needs the signal before it merges (also forces the tier
  on a draft).
- `update-screenshots` — run e2e specifically and render the complete reference
  set into the candidate artifact, which the publisher pushes to the compare
  branch like any other run. Remove the label after that run to avoid
  repeating the full refresh. It is not needed just to _see_ changed
  screenshots: every same-repository run with candidates already links a
  compare view. It also turns off the noise and flap filters; the nightly
  drift refresh PR renders everything with them on.

**What this costs.** Broad and LOW-confidence PRs pay for the complete Electron
suite. That is intentional: those are the changes for which a selector-derived
subset has the weakest evidence. Promotion still repeats the full suite as a
release-branch/environment gate, but a red promotion should no longer be the
first time an ordinary merged change meets e2e.

**Hotfixes.** A commit pushed straight to `release` must be merged back into
`main` immediately, or the branches drift and the next promotion carries a
spurious conflict.

## Quick rule of thumb

| Question the test answers              | Tier              |
| -------------------------------------- | ----------------- |
| Pure logic / data transform            | unit              |
| "Does the view render / wire up X?"    | component         |
| Sizing, computed style, real geometry  | browser geometry  |
| Monaco / terminal / webview / main IPC | e2e               |
| Either end of ACP, incl. the real loop | unit (mock model) |
| Does a real local model drive the loop | local-model eval  |

## Natural conversation scenarios

Live agent tests register fixtures with `installMockScenario` from
`tests/e2e/helpers/mock-scenario.ts`. The composer contains the same kind of request
that a user would send. Model control data stays in typed test setup:

```ts
const scenario = await installMockScenario({
  title: 'Inspect Project Sources',
  turns: [
    {
      user: 'List the src directory.',
      responses: [
        { toolCalls: [{ name: 'list_dir', args: { path: 'src' } }] },
        {
          expectToolResults: [{ name: 'list_dir', includes: 'main' }],
          text: 'The src directory contains the main process and renderer sources.',
        },
      ],
    },
  ],
})
await setComposerValue('List the src directory.')
await $('.submit-btn').click()
await waitForAgentIdle()
await scenario.assertComplete()
```

Each response corresponds to one provider call; a tool response runs through the
real agent loop before the next response is emitted. Include the final assistant
reply in the same turn. Match the exact submitted text and assert relevant tool
results so a successful-looking answer cannot hide a failed action.

For queue, stop, or running-state tests, give a response `waitFor: 'working'`.
Wait for `scenario.waitForHold('working')`, make the user interactions/assertions,
then call `scenario.release('working')`. Set `allowAbort: true` on a turn whose
expected outcome is cancellation, and stop it through the UI. Avoid wall-clock
sleeps to keep a model turn open. `chunkDelayMs` can pace a fixture when the test
specifically checks streaming. After capturing a running state, release or cancel
it and wait for the expected outcome; leaving a held response behind is a failed
scenario.

Scenarios bind to a thread, survive its consecutive provider instances, and do
not advance on background label-generation requests. Before restarting Electron,
call `scenario.assertComplete()` to verify consumption while the registrations
still exist. The helper records that successful assertion across the restart.
The helper checks that
registered steps were consumed and clears registrations after each test. A wrong
request, unavailable tool, mismatched result, or unexpected extra turn must fail;
there is no fallback from a registered scenario to a generic answer.

Machine-generated wakeups and prompts that append attachment references may use
`user: { includes: 'a stable prompt fragment' }`. Ordinary composer prompts should
use exact strings. `continueTurn: true` represents a provider recovery response
that causes another model call without a tool; it is only for testing those real
loop recovery paths, and the turn must still end with a final response.

Screenshot helpers reject control tokens and generic mock replies in conversation
text and titles. The fixture guard in `scripts/check-mock-fixtures.test.ts` also
checks executable specs and benchmark tasks. Use seeded realistic transcripts for
static presentation checks, retaining live scenarios where tool execution, IPC,
approvals, queue draining, or cancellation are the behavior under test.
