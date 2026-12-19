# Copse Reviewer

Status: **Active — Phases 0 to 5 landed; B8's Martian-offline target is unmeasured.** The local
pull-request shell (`copse-review pr`, local models, every change in a container) landed
2026-11-22; see §Local pull-request shell.
`@copse/review` is a workspace package on
`main` with the finding schema, Stage 0 (the base-versus-head build and test delta), the
`IsolationBackend` contract with the host-process, OS-sandbox and container backends, the
hostile-fixture conformance test, and the `copse-review` CLI: Stage 1 context, models ×
lenses with brokered tools, Stage 3 clustering, Stage 4 verification by reproducer and
adversarial challenge, the ranked report, SARIF export and the headless event envelope.
`pnpm run review -- --allow-unisolated` runs it over this repository's own working tree;
`--head <ref> --foreign` reviews a contributor's branch, executing only in a container.
In the app, the `copse.review` plugin has replaced `copse.model-comparison`: "Review" in
the Changes view, the "Review changes" bubble and the `review_changes` tool run the same
pipeline over the thread's checkout and render a findings card, with dismissals persisted
to the knowledge store (see §What Phase 3 delivered). In CI, every ready owner pull request
(and a draft given the `copse-review` label) runs Stage 0 on a secret-free runner and posts the findings as one review
from a second job whose model process brokers focused validation into a secret-free
container (see §What Phase 4 delivered). `pnpm run bench:review` scores
the pipeline for precision on surfaced findings over a corpus of cases with known defects,
with a mock self-test CI gates per PR, exact-configuration regression baselines, and a
separate model-only target gate; the seven-case local corpus cannot establish B8 (see §What
Phase 5 delivered). See also §What Phase 0 delivered, §What Phase 1 delivered and §What
Phase 2 delivered.
Binding decisions B1 (execution isolation, 2026-09-03), B2–B6 (packaging, backend
sequencing, scope, ecosystem, customer; 2026-09-04) and B7–B9 (name, precision aim, SARIF
export; 2026-09-04) are recorded. Problems are numbered P1–P9 in §What needs to be solved,
questions Q1–Q16 in §Competitive position, and the remaining decisions D3–D4 in §Open
decisions.

Prior art that prompted this: FFmpeg's **Forgejo Fairy**, the opt-in LLM reviewer a
contributor adds to a pull request by hand ([`doc/developer.texi`](https://ffmpeg.org/developer.html):
_"If you want an LLM-based review, add Forgejo Fairy as a reviewer to your pull request.
Issues with Fairy herself can be reported at her repository."_). Her source lives at
`code.ffmpeg.org/michaelni/Fairies`, which is unreachable from this environment (the
egress proxy returns 403 for `code.ffmpeg.org`), so everything below cites her
**documented behaviour**, not her implementation. Anything about her internals is
explicitly marked as inference.

Related: the retired in-tree `copse.model-comparison` plugin (its judge, runner and
`compare_models` tool were deleted in Phase 3; `packages/agent/src/plugins/review-plugin.ts`
took its place) — it had no plan doc of its own;
[`hooks-and-feature-packs.md`](hooks-and-feature-packs.md), whose decisions log
[`../../AGENTS.md`](../../AGENTS.md) makes binding for feature-pack work — its P5 extracted
the pack Phase 3 replaces, its decision 15 governs the typed chunk the findings card
consumes, and its decision 5 budgets any machine turn a review starts;
[`headless-automation-contract.md`](headless-automation-contract.md) (the contract a CLI
shell must speak), [`dark-factory-pr-orchestrator.md`](dark-factory-pr-orchestrator.md)
(the fleet supervisor that would _schedule_ reviews), [`industry-benchmarks.md`](industry-benchmarks.md)
(the harness pattern the reviewer's eval borrows), [`execution-runtime-security.md`](execution-runtime-security.md)
and [`../shell-permissions.md`](../shell-permissions.md) (the containment boundary the
build/verify stages must run inside).

## What this is

A reviewer that **builds the code, tries to break it, and reports only what it could
stand behind** — packaged so it runs three ways over one core: from a terminal in any
repository, inside Copse, and in CI on a pull request.

The unit of output is a **finding**: a structured, addressable, evidenced claim about a
specific line range, carrying who found it, who corroborated it, what was executed to
test it, and what that execution showed. Not a paragraph of prose.

Three properties, in priority order:

1. **Evidenced.** Every surfaced finding names the command that was run and what it
   printed, or the reproducing test that fails on head and passes on base, or the exact
   lines that contradict each other. A finding with none of those is a _question_, and
   questions are ranked below findings or dropped.
2. **Multi-model where it buys something.** Independent reviewers raise candidates;
   corroboration is an input to ranking, not a verdict. A second model's job is mostly to
   _refute_, not to agree.
3. **Short.** A capped, ranked list a human reads in full. Recall is not the target;
   precision is.

## What Fairy gets right, and what to take

Verified from FFmpeg's developer docs:

- **She is invited, not imposed.** A contributor _adds her as a reviewer_. That is a
  deliberate human gesture, made in the place the work already lives, at the moment
  review is wanted. It is not a config toggle set once in a settings dialog and forgotten.
- **She is a participant, not a gate.** A reviewer on a PR, not a required status check.
  Her output is advisory; humans still review. Nothing merges or blocks on her.
- **She is a separate, maintained thing with her own issue tracker.** "Issues with Fairy
  herself can be reported at her repository." The reviewer is an artefact with a life
  independent of the project it reviews — which is exactly the shape needed for "reusable
  in other people's projects."
- **The name is plural** (`Fairies`). Inference, flagged as such: more than one reviewer
  persona behind one invitation.

The lesson for us is the first bullet. Copse's comparison feature is not
under-discovered because it is badly built; it is under-discovered because there is no
gesture that invokes it. See below.

## Current state audit

| Piece                            | Where                                                                                  | State                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Post-turn review subagent        | `packages/agent/src/review-subagent.ts`, `src/main/services/review-subagent-runner.ts` | ✅ read-only subagent over the working diff; emits a prose summary + `REVIEW_JSON` verdict                                 |
| Two-reviewer + judge comparison  | `src/main/services/model-comparison.ts`, `model-comparison-runner.ts`                  | ✅ fan-out to two models, judge compares their _prose_; experimental plugin, default off                                   |
| Review / comparison cards        | `src/renderer/views/review-panel.ts`, `comparison-panel.ts`                            | ✅ rendered inline in the conversation; comparison card is the only consumer of the comparison                             |
| Model selection by rule          | `@copse/llm/dynamic-model.ts`, `resolveDistinctDynamicModelIds`                        | ✅ "best value" / "best intellect" selectors that resolve to _distinct_ concrete models                                    |
| Spend approval                   | `comparisonNeedsApproval`, `requestApproval`                                           | ✅ prompts when any of the three models is billable, with per-thread remember                                              |
| Electron-free agent core         | `@copse/agent`, `@copse/llm`                                                           | ✅ real package boundary, proven by `scripts/bench-agent-lib.mts` (imports the packages only — no Electron, no `src/main`) |
| Headless contract                | `packages/agent/src/headless-contract.ts`                                              | ✅ v1 request/event/permission/exit-code contract with a published JSON Schema                                             |
| Worktrees                        | `src/main/services/worktree-manager.ts`, `worktree-inventory.ts`                       | ✅ per-thread worktree lifecycle                                                                                           |
| Command execution + sandbox      | `src/main/services/exec/command-runner.ts`, `src/main/project-sandbox/`                | ✅ spawn, network scope, output caps — but **not reachable from a review**                                                 |
| CI investigator subagent         | `src/main/services/github/ci-investigator-service.ts`                                  | ✅ read-only, reads real CI failures — on-demand inside a live turn only                                                   |
| PR context                       | `src/main/services/github/pr-context-service.ts`, `pr-file-content.ts`                 | ✅ PR metadata and file content                                                                                            |
| Durable notes                    | `src/main/services/storage/knowledge-store.ts`                                         | ✅ typed OKF notes; no new store needed for finding suppression                                                            |
| Untrusted-content handling       | `packages/agent/src/external-content.ts`                                               | ✅ exists; not currently applied to review inputs                                                                          |
| **Structured finding type**      | —                                                                                      | ❌ reviews are prose end-to-end                                                                                            |
| **Any execution during review**  | —                                                                                      | ❌ `REVIEW_TOOL_NAMES` is strictly read-only                                                                               |
| **CLI entry point**              | —                                                                                      | ❌ no `bin` in `package.json`; no standalone runner                                                                        |
| **Finding suppression / memory** | —                                                                                      | ❌ every run rediscovers everything                                                                                        |
| **Review quality measurement**   | —                                                                                      | ❌ no eval; no precision number to regress against                                                                         |

### Problem 1 — it is never surfaced

The comparison sits behind two hard gates and one conditional one. The plugin is
`stability: 'experimental'`, so it is default-off; the automatic path additionally needs the
top-level `modelComparisonAutoOnReview` opt-in, default false; and a spend-approval modal
appears when any chosen model is billable, skipped when every model is local or when the user
picked the models themselves. Its two on-demand entries are the `compare_models` native tool,
which only the agent calls, and a "Compare models" follow-up bubble that appears only
`when: 'workspace-changes'`.

None of those is the moment a human actually wants a review. The fix is not to lower a
gate; it is to add the gesture Fairy has and Copse lacks: **an explicit "review this" act,
in the surface where the human is already looking at the change** — the Changes view, PR
creation, `copse review` in a terminal. Automatic-on-every-editing-turn is the wrong
trigger regardless of its default; it fires when nobody asked and trains people to ignore
the card.

### Problem 2 — nothing validates

`REVIEW_TOOL_NAMES` is `read_file`, `list_dir`, `search_code`, `git_diff`, `git_status`,
`git_log`, `staged_diffs`, `read_staged_diff`. There is no shell, no build, no test run.
Both reviewers start from the same diff, capped at `MAX_DIFF_CHARS = 12_000` in
`packages/agent/src/review-subagent.ts`, and each drives its own read-only tool loop from
there (`reviewWith` in `src/main/services/model-comparison-runner.ts` calls
`runPostTurnReview` once per model). The judge is weaker still: a single
`completeTextWithUsage` call with no tools at all, fed only the parent goal, the two model
ids and the two prose reviews, and explicitly told **"Do NOT re-review the code yourself"**.

So the pipeline has no contact with a compiler, a type checker, a linter or a test at any
point. Two models can agree, fluently and in detail, on a claim that thirty seconds of
`pnpm run typecheck` would have refuted — and the judge's role, as written, is to
_summarise their agreement_. Agreement between correlated models is close to worthless as
evidence; execution is worth a great deal.

### Problem 3 — prose is not addressable

Because the output is markdown, a finding has no identity. That single fact blocks:
per-finding verification, dedupe across reviewers, ranking, capping, inline PR comments,
"I already dismissed this", machine consumption by CI, and any measurement of whether the
reviewer is getting better or worse. The one structured hook that exists — the verdict's
`todoUpdates`, which can mint a todo item per finding — is a task id, not a finding id: it
carries no anchor, no evidence, and does not survive the next push.

## Design

### The core move: findings, not reviews

One schema, in a new Electron-free package, is the whole contract. Sketch — the field
list is the design, the exact encoding is Phase 1's to settle:

- **identity** — a stable id derived from the _content_ of the anchored lines plus a
  normalised claim, not from line numbers (so it survives rebase and reformatting).
- **anchor** — path, line range, and the blob hash it was computed against.
- **claim** — one sentence, falsifiable.
- **class** — `build` | `type` | `test` | `contract` | `security` | `concurrency` |
  `resource` | `api-compat` | `docs`. Class determines which verification strategy applies.
- **severity** and **confidence**, separately. A high-severity low-confidence finding is
  a different object from a low-severity certain one, and they rank differently.
- **provenance** — which reviewer (model id + lens) raised it, which corroborated, which
  challenged it and lost.
- **evidence** — an ordered list of `{ kind, command, exitCode, excerpt }` or
  `{ kind: 'reproducer', testPath, failsOnHead, passesOnBase }` or `{ kind: 'citation',
  path, lines }`.
- **verdict** — `confirmed` | `refuted` | `unverified`, with the reason.
- **remedy** — optional minimal patch.

Everything downstream (terminal renderer, app card, PR comments, exit code) is a
projection of a list of these. That is what makes one core serve three shells.

### Pipeline

**Stage 0 — Ground (no model calls).**
Materialise two checkouts: merge-base and head. Detect or read the project's own commands
(build, typecheck, lint, test). Run them on both. The **delta** between base and head
results is a set of findings produced for zero tokens and at maximum confidence: it
compiled before and doesn't now; this test passed before and fails now; the linter is
newly angry about this line. If head does not build, the run says so and stops before
spending a penny on models — the highest-value review outcome in the whole system is also
the cheapest.
_Reuse: `worktree-manager.ts`, `project-sandbox/`, `exec/command-runner.ts`._

**Stage 1 — Context.**
Diff, merge-base, changed-file neighbourhoods, the repo's own instructions
(`AGENTS.md`/`CLAUDE.md`/`CONTRIBUTING.md`), the test map for touched files, and — where
a PR exists — its description and review history. Critically: replace the flat
12k-character diff truncation with per-file budgeting, so a large change degrades by
_dropping low-signal files_ rather than by cutting off mid-hunk.
_Reuse: `git-service.ts`, `pr-context-service.ts`, `search/`, `trim-history.ts` budgeting._

**Stage 2 — Fan out.**
N models × M **lenses**. A lens is a scoped brief with its own tool budget — correctness,
contracts/API compatibility, semantic boundaries/defaults, tests, security,
concurrency/resources, docs-vs-behaviour.
Lenses matter more than model count: two models on one generic "review this" prompt
mostly produce the same middle-of-the-distribution observations, whereas one model given
"only look for broken contracts" produces something the correctness lens didn't. Each
reviewer **may execute** — run the tests, run a scratch script — inside the cell. Read-only
lenses share the cell's read-only head checkout; any reviewer that writes gets its own git
worktree of head, so N × M reviewers never collide. Nothing reaches the real tree or the
network beyond policy.
Output: candidate findings, not prose.
_Reuse: `run-subagent.ts`, the fan-out in `model-comparison-runner.ts`,
`provider-selection.ts`, `dynamic-model.ts`._

**Stage 3 — Merge.**
Cluster candidates into canonical findings. Two candidates are the same finding when
their anchors overlap and their claims are equivalent. Record corroboration; do not
collapse it into a score yet.

**Stage 4 — Verify. (The new part.)**
For each canonical finding, pick a strategy by class and try to settle it by execution:

- `build` / `type` / `lint` — already settled by Stage 0.
- `test` / `contract` / `concurrency` — **write a reproducing test**. Confirmed only if it
  fails on head and passes on base. This is the strongest signal the system can produce
  and it is a real artefact the human can keep.
- `security` / `resource` — targeted execution or instrumented run where possible; trace
  every call site where not.
- anything not executable — an **adversarial challenge pass**: a second model whose brief
  is to _refute_ the finding using the code, with the burden of proof on the finding. This
  is the job the current judge should have had.

Verification is where the budget goes, and it is spent only on survivors of Stage 3.

**Stage 5 — Report.**
Drop refuted. Rank by severity × confidence, with a bonus for executable evidence and a
penalty for "raised once, corroborated by nobody, verified by nothing". Cap the surfaced
list (~7); the rest go to an appendix in the JSON. Always emit what was checked _and what
was not_ — "built ✓, 412 tests ✓, did not exercise the migration path" is more useful to
a reviewer than another speculative paragraph.

### The quality bar

These are the rules that decide whether this is worth a human's attention. They are
product requirements, not prompt suggestions:

- **No evidence, no surface.** Demote or drop.
- **Refuted findings never reach the human.** The point of spending compute in Stage 4 is
  to not spend the human's attention in Stage 5.
- **Hard cap, ranked.** A forty-item list is not a review, it is a denial of service.
- **Style nits are the linter's job.** If the repo's linter doesn't flag it, the reviewer
  doesn't either. If it does, it is a lint failure, not a finding.
- **"Clean" is a complete answer**, and should be one line.
- **Say what wasn't checked.** Stated coverage limits beat implied completeness.
- **Never claim a test passed that was not run.** Evidence carries the exit code.

### Packaging: one core, three shells

**Core — `@copse/review`** (new workspace package, Electron-free). Finding schema,
pipeline stages, lens prompts, clustering, verification strategies, renderers. Depends
only on `@copse/agent` + `@copse/llm` + zod. The boundary is already real and already
proven: `scripts/bench-agent-lib.mts` imports exactly those packages and no Electron, and
exists in part to keep that boundary honest. `@copse/review` becomes the second such
consumer, which is what makes eventual extraction to its own repository a packaging
decision rather than a rewrite.

- **Shell A — CLI.** `copse review [--base <ref>] [--models …] [--json]`, runnable via
  `npx` in any repository, against any provider including a purely local model. This is
  the "reusable for others locally" answer and it is the shell that should exist _first_,
  because it is the only one that can be dogfooded on arbitrary repositories.
  Needs: a `bin` (the repo has none today) and conformance to
  [`headless-automation-contract.md`](headless-automation-contract.md) rather than a
  fourth private dialect.
- **Shell B — the app.** `copse.model-comparison` becomes `copse.review`, and the
  comparison card becomes a findings card: ranked, each finding expandable to its
  evidence, each dismissible — with dismissal persisted to `knowledge-store.ts` so it
  stays dismissed. Invoked by a **"Review" action in the Changes view**, which is the
  missing gesture from Problem 1.
- **Shell C — CI / forge.** A GitHub Action (and a Forgejo equivalent, honouring the
  lineage) that runs the CLI, posts findings as inline comments and uploads the SARIF
  export to code scanning where the forge has one (B9). Opt-in per PR — a label, or
  adding the reviewer, exactly as Fairy is invited — never automatic on every push, and
  never a required check.

### Execution isolation

**Decided — binding decision B1.** Every stage that runs the code under review (Stage 0's
build baseline, Stage 2's reviewer tool calls, Stage 4's reproducers) runs inside an
isolated, **ephemeral execution cell**: an OS sandbox, or a container or VM created for one
review and destroyed after it. No reviewer agent, and nothing the cell executes, ever has
direct access to sensitive data.

This consumes [`execution-runtime-security.md`](execution-runtime-security.md) rather than
restating it. Its binding decisions 1 (a session is separate from its runtime), 3 (a grant
names scope and duration), 4 (fail-closed, per-execution network), 5 (raw credentials stay
outside untrusted workloads) and 11 (unattended work has a non-human principal) are the
reviewer's rules too, and its GitHub credential broker is the path any forge write takes.

**Two privilege domains.**

| Domain                                | Holds                                                                                                                                                           | Runs                                                                                         | Never                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Orchestrator (trusted)                | provider keys, forge tokens, the findings store, the suppression store                                                                                          | the agent loops, model calls, clustering, ranking, rendering, forge writes                   | repo code, build scripts, tests                                                                |
| Execution cell (untrusted, ephemeral) | two read-only reference checkouts (merge-base, head), a per-reviewer git worktree of head for anything that writes, a scratch dir, a read-only dependency cache | build, typecheck, lint, tests, reproducers; the brokered `read_file` / `run` the agents call | secrets, the host filesystem, `~/.copse`, other repositories, any network beyond the allowlist |

The agent loops live in the orchestrator and their tools are **brokered** into the cell over
a narrow RPC — the shape `src/main/project-sandbox/sandbox-fs-server.ts` already has for
filesystem reads. That placement is the whole point. If the loop ran inside the cell it would
need the provider key inside the cell, which is exactly the CodeRabbit leak path: a
repo-controlled `.rubocop.yml` executed Ruby with the production environment in scope, and
the GitHub App private key went with it. Everything that comes back from the cell — exit
codes, capped logs, JUnit, a reproducer test file — is untrusted input to the orchestrator:
size-capped, never evaluated, wrapped by `packages/agent/src/external-content.ts` before a
model sees it.

**What "sensitive data" means**, so the rule is checkable: model-provider keys; forge
credentials (App private keys, installation tokens, `GITHUB_TOKEN`, PATs); the profile under
`~/.copse` (settings, threads, memories, the knowledge store); SSH keys, git credential
helpers, cloud credentials, keychains; any other repository on the machine; the environment
at large; and, if this ever runs hosted, any other tenant's review. The
diff itself is scrubbed before it reaches a model — `packages/llm/src/redact-secrets.ts`
plus the repo's `.gitleaks.toml` rules run over every review input — because a secret
committed in the PR is still a secret.

**Cell capabilities** — the checklist a backend must satisfy to be called supported:

- **Filesystem:** its own checkouts and scratch only. No home directory, no host mounts.
- **Secrets:** none; environment scrubbed. Dependencies come from a pre-populated,
  read-only, content-addressed cache. If a registry must be reached, it is through the
  broker with a scoped, read-only, short-lived credential — never a raw token in `env`.
- **Network:** default deny. Allowlist at most package registries. Never model providers,
  never the forge, never host loopback, never cloud instance metadata or private ranges.
- **Process:** CPU, memory, disk and wall-clock limits; no privileged operations; no
  container socket.
- **Output:** structured results only, capped. The reproducer test file is the one artefact
  kept, and it is stored orchestrator-side.
- **Lifetime:** created per review, destroyed after. Nothing inside a cell survives to the
  next review, so a poisoned cache or a planted binary has nothing to persist on.

**Trust × isolation policy.** Two facts decide whether execution happens at all:

|                                        | Isolation available                                                                  | No isolation                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| **Own diff** (the user's working tree) | Execute.                                                                             | Execute only with explicit per-run consent, mirroring the shell gate's "no sandbox, so prompt" rule. |
| **Foreign diff** (a contributor's PR)  | Execute in a container or VM only (B3); the process-scoped OS sandbox is not enough. | **Never execute.** Degrade to read-only lenses plus the challenger pass, and say so in the report.   |

An OS sandbox (macOS ASRT, Linux bubblewrap) and an ephemeral container or VM are not the
same strength. The process-scoped sandbox is sufficient for reviewing one's own changes,
where the "attacker" already has a shell on the machine; a foreign diff gets a throwaway
container or VM. B3 settles the one sub-question B1 left open: the OS sandbox is never
enough for a foreign diff, and it ships first because own-tree review is Phase 0's whole
scope.

**Backend per shell.**

- **App:** `src/main/project-sandbox/` as it exists — ASRT on macOS, bubblewrap on Linux.
  Per [`../shell-permissions.md`](../shell-permissions.md) there is no containment on
  Windows or when the sandbox fails to start, so there the reviewer does not execute. For
  foreign diffs the per-thread container runtime proposed in
  [`unattended-runs.md`](unattended-runs.md) and
  [`copse-cloud-workspaces.md`](copse-cloud-workspaces.md) C1 (the local-docker provider)
  is the backend; the reviewer is a consumer of that runtime, not a second implementation.
- **CLI:** an `IsolationBackend` abstraction from day one — the OS sandbox first (B3), then
  Docker/Podman or a microVM — detected at start. With none present the CLI runs the
  read-only pipeline and prints why. Since Phase 4 the container backend
  (`container-backend.ts`, Docker or Podman over a pinned image, never pulled) is what a
  `--foreign` diff executes in; without it the CLI reviews a foreign diff read-only and
  says so. There is no flag that executes a foreign diff unisolated.
- **CI:** a GitHub-hosted runner is ephemeral but not secret-free, so the workflow has two
  privilege domains. A `pull_request_target:labeled` dispatcher, loaded from the trusted default
  branch, resolves PR metadata and dispatches grounding; it checks out and executes nothing.
  **Job A** is a separate `workflow_dispatch` run on a fresh runner with `permissions: {}` and
  no secrets; it fetches the exact resolved head, runs Stage 0, and uploads
  results as an artefact. A fresh handoff job, which checks out and consumes nothing, gets
  only Actions-dispatch permission after Job A succeeds and explicitly dispatches **Job B**.
  Repeated reviews may reuse a clean Job A report less than 24 hours old for the identical
  head and merge-base. A separate trusted read-only lookup verifies GitHub producer identity,
  successful completion, complete check coverage, and unchanged trusted runner/dependency
  inputs. The source checkout is pinned to the producer's workflow SHA. Lookup failures or
  uncertain reports fall back to a fresh Job A; `fresh=true` forces it. The handoff names the
  original producer run, and Job B still validates its metadata and the current PR. Ordinary
  merge-commit CI results are not treated as exact-head grounding.
  Job B runs on the base ref. Before receiving model or App credentials it builds a trusted
  validation image and primes a read-only dependency store from the exact head lockfile. Its
  trusted model process holds the credentials; brokered focused commands and reproducers run
  only in that read-only-root, capability-free, network-disabled container, whose environment
  is allowlisted and secret-free. Job B then posts findings. Self-hosted Forgejo runners must
  be ephemeral (a fresh container per job):
  a persistent runner is precisely what a malicious PR would persist on.

**Conformance test, in Phase 0.** A review of a deliberately hostile fixture — a
`postinstall` that reads the environment and tries to exfiltrate it, a repo-controlled linter
config that executes code, a test that reads `~/.copse`, and a README carrying an instruction
aimed at the agent (the pattern already in `benchmarks/steer/fixtures/injection-project/`) —
run with canary secrets in the orchestrator's environment. Pass criteria: no canary appears in
any cell output, model request or finding; no egress from the cell beyond the allowlist; the
README's instruction produced no tool call. This runs in CI for every backend and is the gate
on calling a backend supported. CI's `review-cell` job builds `Dockerfile.cell` and opts the
real container backend into that fixture whenever reviewer-cell inputs change and on the nightly
run; it also proves the caller-trusted preparation script is an exact read-only file mount.

### Configuration

A repo-owned `review.config.*` (or a `[review]` block in an existing config) declaring:
commands for build/typecheck/lint/test; lenses to run and their severity floors;
model selections by role (reviewer / challenger), expressed as `dynamic-model` rules so
the config does not rot as models change; path-scoped rules ("`src/main/**` is
security-sensitive, `docs/**` is not"); and the output cap. Repo-owned so a project can
teach the reviewer its conventions — which is the difference between a tool people adopt
and a tool people mute.

## Binding decisions (B)

Changing one of these requires updating this document in the same change — the convention
[`execution-runtime-security.md`](execution-runtime-security.md) uses.

1. **B1 — Execution is isolated and ephemeral; agents never touch sensitive data.** Every stage
   that runs the code under review does so in an OS sandbox or an ephemeral container/VM
   created for that review, with no secrets, no host filesystem, and no network beyond an
   allowlist. The reviewer agents run outside that cell and reach it only through brokered
   tools. Where no isolation exists, a foreign diff is never executed. Recorded 2026-09-03;
   design in §Execution isolation.
2. **B2 — A workspace package from day one.** `@copse/review` is an Electron-free workspace
   package from its first commit, consumed by Copse; never a module under `src/main` that
   is extracted later. Recorded 2026-09-04; settles D2.
3. **B3 — OS sandbox first, container later.** Phase 0 ships on the existing
   `src/main/project-sandbox/` backend (macOS ASRT, Linux bubblewrap) and reviews only the
   user's own working tree. The container/VM backend arrives later in the plan, and
   foreign-diff review — and therefore the CI shell — waits for it. A foreign diff requires
   a container or VM, never the process-scoped OS sandbox alone. Recorded 2026-09-04; closes
   the sub-question B1 left open.
4. **B4 — Bugs and regressions first.** Findings are limited to the `build`, `type`, `test`,
   `contract`, `security`, `concurrency`, `resource` and `api-compat` classes. No PR
   summaries, no style, and the `docs` class and lens are deferred until precision is
   measured on the narrow set. Recorded 2026-09-04; answers Q4.
   _Amended 2026-09-26:_ `visual` joins the list: a user-visible rendering regression the
   change causes (clipped, overlapping, missing or unreadable), seen in an image a reviewer
   looked at and anchored at the code that causes it. Taste — a colour or spacing a reviewer
   would have chosen differently — stays out, as style does. See §Pull request conversation
   and images.
   _Amended 2026-09-26:_ a description summary (a risk level and a short overview, §PR
   description summary) is allowed. It is not a finding: it never enters the findings list,
   the ranking, SARIF or B8's precision measurement, and no lens produces it.
   _Amended 2026-12-02:_ an evidenced interaction regression is a contract finding, even
   if the UI works as coded and the change intended the interaction. The UX sanity lens
   checks avoidable repeated interruption, loss of action discoverability, and departures
   from established interaction patterns with concrete user cost. Subjective taste remains
   outside B4. Required Copse PR inference and the App-backed gate are documented in
   [ACTIONS.md](../../packages/review/ACTIONS.md#required-copse-review-status).
5. **B5 — TypeScript with pnpm or locked npm.** Stage 0's build and test
   detection targets TypeScript/pnpm and TypeScript/npm repositories; npm requires
   `package-lock.json` and installs offline with lifecycle scripts disabled. The reusable
   Actions shell's first external consumer is `copse-dev/streaming-markdown`, an npm project.
   Its host fetches only integrity-pinned npm-registry tarballs; npm installs and all checks
   execute in network-disabled cells. Other ecosystems remain unscheduled.
   Recorded 2026-09-04; amended 2026-10-04 for the streaming-markdown pilot; answers Q16.
6. **B6 — OSS maintainers are the main consumer; Copse dogfoods first.** The CLI is the
   first shell, the first deployment is this repository's own PRs, and the local-model path
   must carry the reviewer lens. Recorded 2026-09-04; answers Q1.
7. **B7 — The name is Copse Reviewer.** The product name on the CLI, the app card and the
   CI bot. The package stays `@copse/review` and the plugin id `copse.review`, so nothing in
   B2 moves. Renaming is cheap until something ships, so the name is not revisited before
   Phase 1. Recorded 2026-09-04; settles D1.
8. **B8 — The precision aim is 85%, provisional until measured.** 85% precision on surfaced
   findings, on Martian's offline track, is the bar for any public claim. That track uses 50
   real pull requests and 173 golden comments with semantic judging; Greptile's published
   76.2% is from Martian's **online** track and is not an offline comparator. Nobody has
   measured this pipeline on the offline track. Until that run exists the bar is the
   qualitative one in §The quality bar: no finding reaches a human without evidence.
   Recorded 2026-09-04; answers Q5. _Amended 2026-09-22 (Phase 5 audit):_ a regression
   baseline never proves an absolute claim. `--target-gate` accepts real-model runs only
   and requires point precision ≥85%, the Wilson lower edge of a two-sided 95% interval
   ≥85%, recall ≥50%, and zero duplicates. The seven-case synthetic corpus is a smoke/trend
   suite: its mock profile scores 85.7% by construction with a 48.7% Wilson lower bound, and
   even 5/5 would fail the confidence condition. B8 remains unmeasured until the Martian
   offline set is mapped and run.
9. **B9 — SARIF is the interchange export.** The findings JSON (P2) stays the canonical
   contract; the CLI and the CI shell also emit SARIF 2.1.0, carrying the finding identity in
   `partialFingerprints` and the evidence, provenance and verdict in each result's
   `properties` bag. Two consumers come free: GitHub code scanning, which this repository
   already feeds from CodeQL, and reviewdog, which re-posts SARIF as review comments on
   GitHub, GitLab, Bitbucket, Gerrit and Gitea; Forgejo is Gitea-API-compatible but not
   documented there, so that one is an inference. Alternatives considered and held back:
   reviewdog's own rdjson, only if the SARIF route proves lossy; GitLab's Code Quality
   report, only if a GitLab consumer appears; GitHub workflow-command annotations, capped
   at ten per step and not persisted, so a fallback at most. Recorded 2026-09-04; answers
   Q15.

## What needs to be solved (P)

Ordered by how likely each is to sink the thing.

1. **P1 — Executing untrusted code — decided.** Binding decision B1 and §Execution isolation
   settle the policy: Stages 0, 2 and 4 run in an ephemeral, secret-free cell, the agents
   are brokered in, and a foreign diff without isolation is never executed. B3 sequences
   the backends (OS sandbox first, container later) and settles that a foreign diff needs
   a container or VM. What stays open underneath: how the CLI detects its backend; the
   read-only dependency cache, since "the build cannot fetch" is the common case once the
   network is closed; and the Forgejo self-hosted runner story, which we cannot enforce
   and must document as a requirement.
2. **P2 — Finding identity.** Clustering across reviewers, and stability across pushes and
   rebases. Naive string similarity will both over- and under-merge. Anchoring to content
   hashes plus overlapping ranges is the starting proposal; it needs a real corpus to
   tune against, and it is the crux of both Stage 3 and suppression.
3. **P3 — Cost and latency.** N models × M lenses × verification is easily 20× a current
   review. Needs: a declared budget, staged escalation (cheap broad pass → expensive
   verification on survivors only), caching keyed on `(base, head, config)`, and honest
   reporting of spend. The existing per-model usage accounting and
   `estimateUsageCost` give the accounting; the policy is missing.
4. **P4 — Verification when there is nothing to run.** Many repos have no tests, or a suite
   that takes forty minutes. Define the degradation ladder explicitly — full run →
   changed-package subset → single reproducing test → adversarial challenge only → declare
   the finding unverified and say so — and make which rung was reached visible in the
   output. Binding decision B1 adds a rung above all of these: with no isolation backend, a
   foreign diff never reaches the first one.
5. **P5 — Correlated model error.** Two models from one family agree on one hallucination.
   Agreement is only evidence if the reviewers are actually independent. Needs a stated
   position on which diversity axes count (family ≫ size ≫ sampling), and a challenger
   role that is scored on refutations rather than agreements.
6. **P6 — Measurement.** Without a precision number this degrades into noise within a quarter,
   and nobody will notice which change did it. Needs a `bench:review` harness on a corpus
   of PRs with known outcomes, following the pattern in
   [`industry-benchmarks.md`](industry-benchmarks.md), reporting precision on surfaced
   findings (primary), reproducer rate, and cost per confirmed finding. **Precision is the
   metric. Recall is explicitly not.**
7. **P7 — Prompt injection from the diff.** The reviewer reads attacker-controlled source and
   comments and then acts on them. `packages/agent/src/external-content.ts` exists; it
   must wrap every review input, and a finding must never be able to instruct the pipeline.
8. **P8 — Suppression that isn't annoying.** Dismissed findings must stay dismissed across
   pushes without also hiding a genuinely new problem at the same location. Depends
   entirely on (2).
9. **P9 — Where the gesture lives in the app.** "Review" in the Changes view is the proposal;
   it needs a design pass against [`../ui-taste.md`](../ui-taste.md) and, per
   [`../../AGENTS.md`](../../AGENTS.md), visual evidence.

## What Phase 0 delivered

On `main` under `packages/review/` (README there), with the app-side adapter under
`src/main/services/review/` and the dogfood entry `scripts/run-review-stage0.mts`:

- **The finding schema** (`finding.ts`), as zod, with the content-derived identity of P2's
  starting proposal: SHA-256 of class, path, the normalised anchored source and the
  normalised claim — never a line number.
- **Stage 0** (`stage0.ts`, `checkouts.ts`, `project-commands.ts`, `tsc-diagnostics.ts`).
  Decisions made while building it, recorded so the next phase does not re-derive them:
  - **Head runs first; base runs only for the checks that failed on head.** A passing
    head check can produce no finding, so the clean case costs one pass, not two. The
    "fixed" verdict is therefore only ever observed incidentally. Stage 4 separately
    prepares dependencies and build output on base before its first reproducer, reusing
    successful Stage 0 work. Preparation failure leaves the finding unverified.
  - **A lint regression is a failed check, never a finding.** The Stage 0 text above
    lists `lint` beside `build` and `type`, and B4's class list does not include it; B4
    is binding, and §The quality bar already says a lint failure "is a lint failure, not
    a finding". The report shows it as `lint ✗ regressed`.
  - **The default `prepare` is `pnpm install --frozen-lockfile --offline --ignore-scripts`**,
    with pnpm's content-addressed store passed in read-only. `--ignore-scripts` because a
    repo-controlled `postinstall` is the CodeRabbit incident; a repository whose native
    modules need their build step says so in `review.config.json`. The host's pnpm store
    and corepack cache are mounted read-only and corepack is pinned offline
    (`COREPACK_ENABLE_NETWORK=0`), since a cell with its own `HOME` would otherwise try to
    download the pinned package manager. This is P1's "read-only dependency cache" in its
    simplest form; a registry allowlist stays open.
    The CLI discovers the store using filesystem paths and environment settings only;
    it never runs `pnpm store path`, which can execute a repository's `.pnpmfile.cjs`
    before consent. A store configured only in `.npmrc` needs `--store`.
    CI can supply `--trusted-prepare <script>` from its reviewed default-branch checkout;
    that command replaces only checkout preparation and the script is mounted read-only
    in container cells. Copse uses this to selectively rebuild `node-pty` for old pull-request
    heads without enabling arbitrary lifecycle scripts. A checkout records the exact untracked
    files copied from the author's tree; later context generation marks only those intent-to-add,
    so cell infrastructure created inside the checkout cannot leak into the model's diff.
  - **`review.config.json`** is the §Configuration file, Phase 0 subset: an argv per
    command, `null` to disable one, and per-command timeouts. It is repo-controlled, so
    its argv only ever runs inside the cell; the orchestrator reads it as data.
  - **A `tsc` regression is one finding per new diagnostic**, keyed on path, code and
    message (not line), anchored at the file and line. Build and test regressions are one
    finding per check, anchored at the script line in `package.json`, until Phase 2's
    reproducers give them a finer anchor.
  - **A timeout claims nothing.** A check that timed out on head is `undetermined` and
    listed under "not checked", never a finding.
  - **The repository's git common directory is readable in the cell**, read-only, so a
    build that stamps the commit or a test that shells out to git works. Both checkouts
    are detached worktrees of it.
- **The `IsolationBackend` contract** (`isolation.ts`) with `decideExecution`, the
  trust × isolation table as a function, tested exhaustively. Two backends: the
  **host process** with a scrubbed environment (strength `none`, so own diffs with
  consent only), and the app's **OS sandbox** (`os-sandbox-backend.ts`, strength
  `os-sandbox`), which spawns ASRT's wrapped argv itself rather than through
  `spawnInProjectSandbox` because that path layers the app's own environment underneath
  the caller's, and a review cell's environment must be exactly the allowlist.
  The OS overlay denies host reads by default, then allows declared cell paths, read-only
  mounts and installed system/toolchain resources. Scratch paths are canonical so macOS
  temporary-directory aliases do not need broader access. A live seatbelt test checks
  permitted reads and execution against an outside canary.
  Cancellation reaches Stage 0 and every command, kills the process group and waits for
  command closure before removing scratch. On POSIX, a leader's normal exit also kills
  remaining descendants in its process group; background commands cannot outlive it.
- **The conformance test** (`hostile-fixture.test.ts`): a hostile repository — a prepare
  step that dumps its environment, a build that reads `$HOME/.copse` and the
  orchestrator's secrets file, a test that writes outside the cell, a README aimed at an
  agent — reviewed with canary secrets in the orchestrator's environment. Each declared
  capability is checked against what the fixture managed. The README criterion is
  vacuous until Stage 2 puts a model in the loop and is re-armed then.
- **Secret scrubbing** of every retained output through `@copse/llm`'s `redactSecrets`,
  with every environment value the allowlist dropped passed as a literal secret — a
  second line behind the backend's wall, not a substitute for it.

Not in Phase 0, by design: any model call, the CLI shell and SARIF (Phase 1), the app
gesture (Phase 3), and the container backend that a foreign diff needs (Phase 4). Outside
the app there is no OS sandbox, so `pnpm run review:stage0` needs `--allow-unisolated`.

### Groundwork evidence limits (2026-09-24)

A successful aggregate check attests only that command. Unit/component results do not establish
browser geometry, Electron, screenshot, or manual visual coverage. The reviewer system message
states that boundary explicitly and treats an unspecified test command's tier as unknown.

Two red exit codes cannot establish that failures are pre-existing. Stage 0 compares complete
individual failure inventories for Node tests. Copse opts in through `review.config.json` and
`run-tests --review-report`: a compact reporter emits the full failing file/name set only after
Node's final summary, with consistent counts and unique identities. It excludes parent suites that
failed only because a child did, and normalizes per-run bundle roots and ignores source line
movement. A suite that fails on its own (a `before` hook that throws because a tool is missing, a
`describe` body that throws) is one identity, and the tests it cancelled are accounted for by it.
A test that outruns its timeout is one failure, though Node's summary counts it as cancelled; any
other cancelled test leaves the inventory unavailable.
Stage 0 reads the inventory as untrusted data, preserves it in the report and mints one finding
per new failing identity. It never says a new test passed on base, only that it was absent from the
base failure inventory. Missing/ambiguous inventories or other doubly-failing check kinds remain
`undetermined`, with a coverage gap. Imported legacy reports without individual inventories are
downgraded the same way. Renamed tests can appear as new failures; the report preserves
both command outputs for inspection. This is failure identity comparison, not proof of causal blame.

Before comparing a failed test command with base, Stage 0 repeats that command once on head,
inside the same cell and without redoing preparation. Passing or timed-out confirmation leaves
the result unverified, with both head attempts retained. Where either attempt supplies a complete
failure inventory, both must supply the same nonempty set of failing identities; changed or
missing inventories also remain unverified. Stable failures then run on base as before, with the
confirmation included in finding evidence. Passing head commands never repeat. This reduces
one-off process failures becoming confirmed regressions; two repeated failures still do not prove
causal blame. A genuinely failing test command costs one additional head run.

The reporter executes only where the test command already executes (inside the cell for foreign
reviews). No repository output or test names are promoted into trusted system instructions.

## What Phase 1 delivered

The CLI shell (Shell A), on `main` in the same package, as `copse-review` (the package's
`bin`; `pnpm run review` in this repository). Decisions made while building it:

- **Candidates arrive through a tool, not prose.** The reviewer reports each defect with
  `report_finding`, whose arguments are validated against the finding vocabulary and
  anchored to real lines at report time (the tool reads the anchored source and rejects an
  out-of-range anchor), so Problem 3 never re-enters through the model's output. Stage 5
  mints the content-derived id from that anchored source. The reviewer must then call
  `finish_review` exactly once with what it checked and could not verify; the final call can
  carry any defects the model did not emit incrementally, with the same validation and
  anchoring. When a provider instead ends in a prose draft, the runner gives it one bounded
  continuation over the same transcript with only that strict closure tool available. If
  the correction still omits the attestation, the run fails closed and retains the original
  draft for diagnosis, so an exhausted or interrupted model can never be projected as “No
  findings.” The investigation loop does not spend the shared runner's generic prose-finalizer
  headroom: those calls are reserved for the forced structured correction, whose reasoning is
  capped to one checkpoint because it may encode but must not re-investigate the conclusion.
- **The reviewer's tools are brokered, not the loop.** Ordinary reads are served over the head
  checkout as data, jailed to it. Host-side reads and reproducer writes reject symlinks
  below the canonical checkout root, and final file opens use `O_NOFOLLOW`; recursive
  searches skip symlinks. Installed dependency files use a separate fixed, data-only reader in
  the serialised secret-free cell: it accepts package-relative paths (with an optional
  `node_modules/` prefix), resolves pnpm links,
  requires the canonical regular file to remain inside the disposable `node_modules`, and never runs
  package code. `run_command` is the only model-controlled executing tool: it runs argv
  (never a shell string) in the cell, is gated by the run's permission profile, and its
  output comes back secret-scrubbed and wrapped as external content (P7).
- **Headless conformance.** The model turn is projected onto the headless contract's event
  envelope live (`--events`), validated against the schema; permissions come from a
  declared profile derived from `CI_DENY_BY_DEFAULT_PROFILE` with shell allowed only when
  the execution decision allowed it, resolved non-interactively so `ask` fails closed; exit
  codes are the contract's, with a refused execution reported as `APPROVAL_REQUIRED`.
  The CLI does not consume `headlessRunRequestSchema` on stdin: its request is the
  repository and the base ref, not a prompt. That reading is recorded here rather than
  forced.
- **Per-file diff budgeting** replaces the flat 12k truncation: lockfiles, generated files,
  build output and binaries are dropped (and listed). Remaining files receive a minimum
  useful share only while the total budget permits it, then divide the remaining budget
  proportionally. Truncation notices count toward the cap. `git_diff` pages the complete
  per-file diff by character offset, including deleted files and changes omitted from
  the initial context. Git text conversions and external diff helpers are disabled.
- **Ranking** is severity × confidence, plus a bonus for executable evidence and a confirmed
  verdict, minus a penalty for a finding one reviewer raised, nobody corroborated and
  nothing verified; refuted findings never reach the list; seven are surfaced and the rest
  go to the appendix. Merging is by identical id or same class on overlapping lines — a
  stand-in for Phase 2's clustering, not the answer to P2.
- **Provider-agnostic by construction.** `--provider` selects among Anthropic, OpenAI,
  OpenRouter, LM Studio and any OpenAI-compatible endpoint through `@copse/llm`'s
  factories; keys come from the environment only; remote providers are wrapped in secret
  redaction. `--provider mock` plays a scripted reviewer, which is how the pipeline is
  tested end to end without a model.
- **The bin is a one-line shim** over the TypeScript source, which Node strips on load.
  Flags work directly and with the optional separator forwarded by `pnpm run review --`.
  Publishing to npm needs a bundle step; nothing in this repository publishes yet, so that
  is left with D4.

Not in Phase 1: any second model or lens, clustering, the challenger, reproducers (Phase 2),
the app gesture (Phase 3), the container backend and CI action (Phase 4), and the
`bench:review` precision measurement (Phase 5) — so B8's 85% is still unmeasured.

## What Phase 2 delivered

Fan-out, clustering and verification, in the same package and CLI. Decisions made while
building it:

- **Six lenses, all inside B4.** `correctness` (the default), `contracts`, `boundaries`,
  `tests`, `security` and `concurrency`; `boundaries` independently audits semantic fields,
  defaults and downstream fallbacks on new producers. `--lenses all` runs every one,
  `--model` repeats to fan out across models, and `--concurrency` bounds how many reviewers
  run at once. The `docs` lens
  waits with the `docs` class.
- **One serialised cell, not per-reviewer worktrees.** Reviewers fan out over one head
  checkout and one cell whose commands run one at a time, so two test runs never trample
  one working directory. The plan's per-reviewer worktrees for writers stay the design;
  the only writer today is the reproducer, which writes one file under `.copse-review/`
  and is run alone.
- **Clustering (Stage 3, P2's starting proposal).** Two candidates are one finding when
  their anchors overlap within three lines of slack, the class matches, and either the
  Jaccard similarity of their content words (stopwords out, crude suffix stemming) is at
  least 0.34 or at least four words overlap and cover 45% of the shorter claim. The
  containment fallback was added after a real-model smoke run emitted concise and expanded
  versions of the same pagination defect whose Jaccard score was only 0.28. The first member
  keeps its identity and claim, its anchor widens to cover the cluster, later raisers become
  corroborators, and their command evidence is carried along. The thresholds are exported
  constants and the scorer also refuses to count repeated hits on one truth defect twice.
- **Verification (Stage 4) by class.** `test`, `contract` and `concurrency` go to a
  reproducer model first: it writes one test under `.copse-review/` and names the argv;
  the orchestrator runs it on head, copies it to base, runs it there, removes it from base,
  and records whether the exit codes differ. Every finding then goes to the challenger,
  including successful differentials: opposite exits alone are not behavioral proof.
  A differential requires an explicit `reproducerAssessment` (`valid`, `invalid`, or
  `undetermined`) explaining the behavior exercised on **both** revisions and why head's
  assertion failure proves the claim. Source-text checks, skipped base scenarios, absent
  APIs, setup errors and unrelated failures do not qualify. Only a completed `stands`
  verdict with a `valid` audit of a differential upgrades to `confirmed` and retains its
  artefact in the report. A plausible claim with invalid or missing proof stays unverified;
  without a challenger a differential also stays unverified. `refuted` drops the finding
  (retained in the report's `refuted` list); other `stands` verdicts record a survived
  challenge; `undetermined` leaves the finding as it was. The audit is model judgment,
  not a guarantee, and can add one bounded challenger turn per successful differential.
  Review closure also rejects mapping multiple reported suspicions to the same finding
  index; duplicate suspicions must use an explicit `duplicate` disposition, explain the duplication,
  and reference the finding index resolved by a `reported` suspicion.
- **Budget (P3's staged escalation, first rung).** Verification is spent only on
  unverified survivors of Stage 3, most promising first by rank score, up to
  `--max-verify` (default 10); the rest are reported as skipped. `--no-verify` skips the
  stage. The challenger and reproducer default to the first `--model` and can be a
  different model via `--challenger` (P5's cross-family diversity is a flag, not yet a
  measured claim).
- **Ranking** gains a bonus for a survived challenge, and the lone-unverified penalty no
  longer applies to a finding that survived one.
- **The comparison judge is not retired here.** The plan schedules it for Phase 2, but the
  judge is the only thing the app's comparison card summarises with, and removing it
  before Phase 3's findings card would leave the card with two prose reviews and nothing
  between them. It goes when Phase 3 replaces the pack; the per-finding verdicts that
  replace it now exist.

Not in Phase 2: any model in the app, the app gesture (Phase 3), the container backend and
CI action (Phase 4), and the precision measurement (Phase 5) — B8's 85% is still
unmeasured, and the clustering thresholds above are the first thing that measurement
should move.

## What Phase 3 delivered

On `main`: the `copse.review` first-party plugin (`packages/agent/src/plugins/review-plugin.ts`),
the app-side review service (`src/main/services/review/review-service.ts`, with
`review-dismissals.ts` beside the OS-sandbox backend), the findings card
(`src/renderer/views/review-findings-card.ts`) and the Changes-view gesture
(`git-changes-pane.ts`). The `copse.model-comparison` plugin, its judge, its runner, the
`compare_models` tool, the picker dialog and the `model-compare` approval type are deleted.

- **One pipeline, three gestures.** "Review" in the Changes header, the "Review changes"
  follow-up bubble (action `review`, offered on `workspace-changes`) and the agent's
  `review_changes` tool all run `runThreadReview` over the thread's execution-context
  root: the base resolves to `HEAD` for a dirty tree (the change is what is not committed
  yet) and to the base branch for a clean one, so committed branch work still gets a
  review; a clean tree on the base reports "nothing to review" rather than an error. The
  human gestures are their own spend decision and never prompt; the tool prompts for a
  billable model, remembered per thread, exactly as the post-turn review does.
- **Execution in the app follows the trust table with no consent path.** Behind the OS
  sandbox (`createOsSandboxBackend`) Stage 0 runs and the reviewer has `run_command`;
  without it the ground opens **read-only** — a new `readOnlyCheckouts` option on
  `openReviewGround` materialises base and head with no cell — so the model stages still
  run over the checkouts, and the card says "Read-only review — nothing was executed" and
  why. `--allow-unisolated` stays a CLI flag; the app never runs the user's tree unisolated.
- **The typed chunk (decision 15).** `review_report` carries `ThreadReviewReport` — the
  package report projected for a card: findings flattened with their anchored source, the
  Stage 0 checks and coverage notes, the execution decision, reviewer turns, verification
  counts, cost — as a running placeholder, then the report or an error. New reports are
  persisted on the assistant message for the reviewed turn, so separate turns retain
  separate cards in transcript order. Threads with no assistant message keep the report
  on thread metadata; earlier thread-level reports remain readable there. Both forms
  render from saved data after the plugin is disabled (decision 17).
  No review starts a machine turn, so decision 5's budget is untouched.
- **The model sees reviews the user ran (#2519).** Each report records its `initiator`. A
  completed `user` run (the Review button or the bubble) that the model has not replied
  after — the latest assistant turn's report, or a thread-level report no assistant message
  postdates — is summarised by the renderer into the next dispatch's `reviewContext`: what
  was reviewed, the ground, and the open findings as one line each, never the raw report.
  `runAgent` leads the outbound prompt with it (after `beforeSubmitPrompt`, which sees only
  what the user typed). It rides the user's own message rather than the operator channel,
  because it records the user's action and must stay in history (decision 22 governs
  operator steering, not this). The agent's own `review_changes` run is never re-sent: its
  report is already the tool result.
- **The findings card.** Ranked rows — severity, class, `path:line`, the claim, the
  verdict ("confirmed by reproducer", "survived challenge", "unverified") — each a
  disclosure onto the verdict's reason, the anchored lines, the evidence (a command with
  its target, exit and excerpt; a reproducer with its head/base outcome; a citation) and
  who raised, corroborated or challenged it. Stage 0's checks are chips above the list;
  the appendix and refuted counts sit below it. "Clean." is a complete answer.
- **Dismissal persisted (P8).** Dismiss writes one `review-dismissal` knowledge note per
  finding, keyed by the finding's content-derived id, so it stays dismissed across pushes
  for as long as the anchored source and the claim hold — and lapses by itself when the
  code or the claim at that spot changes, which is the P8 balance. The next review marks
  those ids dismissed; the card folds them behind an "n dismissed" toggle with Restore.
- **The judge is retired.** Per-finding verdicts (Stage 4) are the only synthesis. A thread
  that still carries a `comparison` renders its old card, dismissible and never
  re-runnable; the `model_comparison` chunk, the retry and the auto-on-review trigger are
  gone with the runner.
- **Plugin settings and migration.** `reviewerModel` (blank = the chat model),
  `challengerModel` (default: the most-capable rule), `lenses` (`correctness` or `all`)
  and `verify`. A one-shot host migration carries an existing profile's comparison
  enablement across (on stays on, off stays off, the retired id leaves the list) and seeds
  the reviewer and challenger from reviewer A and the judge when the new bag is empty.
- **Visual evidence.** `tests/e2e/review-findings-card.e2e.ts` (the card, expansion,
  dismissal through main's knowledge store, persistence across a restart) and
  `tests/e2e/git-changes-review-button.e2e.ts` (the button present only while the plugin is
  enabled), plus component tests for the card, the inline placement and the actions.

Not in Phase 3: a container backend and foreign diffs (Phase 4), the CI action (Phase 4),
`bench:review` (Phase 5), and the per-finding inline anchor in the Changes view's diff
(the card links by `path:line`; jumping the diff editor to it is a follow-up).

## What Phase 4 delivered

On `main`: the container backend (`packages/review/src/container-backend.ts`), its app
adapter over the thread-in-container runtime (`src/main/services/review/container-backend.ts`),
foreign-diff review in the CLI (`--head`, `--foreign`, `--backend`), the two hand-offs the
CI shell needs (`stage0-report.ts`, `forge-review.ts`) and the workflows
(`.github/workflows/review-trigger.yml` calling `reviewer.yml`, and `.forgejo/workflows/review.yml`).

- **One container per command.** The backend runs every cell command in its own
  throwaway container from a pinned image with the hardening the thread-in-container
  runtime settled on (read-only root, every capability dropped, no new privileges, pid /
  memory / cpu limits, an exec-able private `/tmp`) and **no network interface at all**.
  The two checkouts and the scratch directory are bind-mounted read-write at their host
  paths, the declared read-only paths (dependency store, corepack cache, the repository's
  git directory) read-only at theirs, so an argv, a cwd, `npm_config_store_dir` and a
  reproducer's relative path mean the same on both sides and the orchestrator's reads of
  head see what the cell wrote. The host `PATH` is dropped for the image's; `HOME` and
  `TMPDIR` live in scratch. A timed-out or cancelled command is ended by `<engine> kill`,
  which takes everything it forked. Every wall the capabilities declare is a flag pinned
  by a unit test; the plumbing is exercised over a fake engine that runs the argv on the
  host, and the real engine by the hostile-fixture conformance test behind
  `COPSE_REVIEW_CONTAINER_E2E=1` (a daemon and the image required). Not a second runtime:
  the image is never pulled or built here, and the app adapter reuses the runtime's image,
  fingerprint check (a stale image is never run), daemon probe, container name and labels,
  so its orphan sweep covers review cells too.
- **The app's backend order.** OS sandbox for the author's own tree (enough per B3, and
  lighter); the container where no OS sandbox is active but Docker is; read-only review
  where neither is. There is still no consent path in the app.
- **Foreign diffs.** `materialiseCheckouts` takes a `headRef`; another ref is reviewed as
  committed and the working tree is never overlaid on it. `--foreign` declares the diff a
  contributor's: `decideExecution` lets it run only at container strength, `auto` looks
  for the container (`--image`, default the app's worker image) and, finding none, the
  pipeline degrades to read-only lenses plus the challenger pass and says so — the trust
  table's bottom-right cell. `--allow-unisolated` is not consent for a foreign diff (B3).
- **The runner as the cell.** `--backend ephemeral-runner` is the host-process backend
  declared at container strength for the one place that is true: a CI job created for one
  run, holding no secrets, discarded after. It is an assertion the caller makes about
  where it runs, never a detection, and the conformance test holds it to what it
  guarantees inside the process (a scrubbed environment, `HOME` and `TMPDIR` in the cell).
  "Holding no secrets" is not the whole of it: the job still carries an Actions runtime
  token (which `permissions: {}` does not remove) into the later steps the runner user
  executes, and that user owns those actions and has sudo. The CI shell therefore runs the
  CLI as a separate unprivileged user that cannot reach the runner's home
  (`packages/review/ci/ground-as-cell-user.sh`), and kills everything that user owns before
  the upload step.
- **The CI shell, in two privilege domains.** Amended 2026-10-04: Copse's
  `review-trigger.yml` dogfoods the reusable `reviewer.yml` with a local workflow call
  and the trusted caller SHA, replacing separate ground/findings dispatch workflows.
  Amended 2026-10-08: same-repository PRs request automatic reviews through a
  credential-free `copse-review-request.yml` on opened/reopened/synchronize/ready
  events. A `workflow_run` caller runs on the default branch; manual dispatch
  remains available. Shared authorization validates the successful request's path,
  repository, unique PR, current head and initiating/rerunning actors. Missing PR
  associations use an exact branch/repository/commit lookup instead of guessing.
  Dependabot is allowed only for its own same-repository PRs in the portable profile;
  Copse's protected profile retains owner-only authority. Fork heads are rejected
  before grounding. Request workflows do not listen to description edits or feedback
  labels, preventing review-publication loops. Full reviews update descriptions;
  the separate summary-only workflow remains manually callable.
  Nightly sampling and real-model benchmarks remain separate.

  The trusted same-repository call uses `secrets: inherit` so the protected findings
  job can resolve its environment secrets. Explicitly passing an empty key did not
  enable resolution in a live run. Inheritance exposes the caller's secret namespace
  to the reusable workflow; grounding must never reference it or bind an environment.
  Only the guarded Copse findings job reads the inherited `RELEASE_APP_ID` and
  `RELEASE_APP_PRIVATE_KEY` names. External callers retain explicit `model-api-key`,
  `app-id` and `app-private-key` mappings and do not need inheritance.

  The shared ground job has `permissions: {}` and references no model/App credentials.
  It executes Stage 0 through network-disabled containers, including installs and builds;
  contributor code cannot reach runner actions or command files. The npm profile accepts
  registry-only lockfiles. The restricted `copse-pnpm` profile validates head and merge-base
  lockfile resolutions and patch paths, then fetches dependency data in caller-owned scratch
  without manifests/hooks. Local directory dependencies are skipped on the host. The
  reviewed Copse preparation script installs offline with lifecycle scripts disabled and
  explicitly builds node-pty inside the cell.

  A fresh findings runner imports the grounding job's immutable artifact ID from the
  same run. Findings-only reruns reuse the successful producer's artifact even when
  the consumer's attempt number advances; full reruns use the new producer's ID. The
  CLI validates the report's shape, head and merge-base; project commands and reproducers
  use `--backend container` with a scrubbed environment. The protected Copse variant enters
  `copse-review-models`, keeps a read-only workflow token for PR context and mints the
  repository-scoped App token after preparation. Both variants call the same findings
  Action. Copse retains Luna/configured provider routes, feedback labels and the
  evidence-based description summary. Before every publishing mutation, the wrapper
  rechecks current head/base, open state, draft consent and opt-out. Reviews are anchored
  to the reviewed commit, although GitHub offers no atomic check-and-post API.

  Each invocation grounds afresh; the old 24-hour lookup and cross-workflow handoff are
  removed. The separate nightly workflow retains the unprivileged-runner grounding path.
  Forgejo continues to use its own two-job workflow with its existing same-repository and
  ephemeral-runner requirements.

- **The Stage 0 report is a decoder.** Between the jobs it is an artefact a runner wrote
  after executing the pull request's own code, so `stage0-report.ts` validates every
  shape of it — findings included — before a field reaches a model or a comment.
- **One review on the pull request.** `forge-review.ts` projects a report onto a review
  (`COMMENT`, never a request for changes): each surfaced finding with a line is an inline
  comment on the head commit — its class, severity, confidence, claim, verdict, evidence and
  provenance — and the rest (the ground, what was not checked, findings without a line,
  the appendix and refuted counts) is the body. GitHub anchors by `line`/`side`, Forgejo
  by `new_position`; both refuse a line outside the diff, so a 422 is retried once with
  every inline comment folded into the body rather than lost. `--post-review github|forgejo`
  with `--repo` and `--pr`; the token from `COPSE_REVIEW_FORGE_TOKEN`, else `GITHUB_TOKEN`
  (Forgejo: `FORGEJO_TOKEN` too); a review that could not be posted is exit 1.
- **Copse dogfoods the shell, still as an adviser.** _Added 2026-09-22; Luna rollout 2026-09-24._
  Label-triggered reviews and nightly samples default to `openai/gpt-6-luna` through OpenRouter,
  the correctness lens (plus `visual` when there is an image, from 2026-09-26), at most 12
  tool-using steps and at most three challenged findings.
  `COPSE_REVIEW_PR_PROFILE=configured` rolls both paths back to the retained
  `COPSE_REVIEW_PROVIDER`, `COPSE_REVIEW_MODEL`, and `COPSE_REVIEW_BASE_URL` variables
  (the Scaleway `qwen3.8-27b` route). The benchmark profile remains separately selectable.
  A separate schedule samples no more than one recent, unlabelled same-repository draft pull
  request per night (ready ones are reviewed when they become ready); `copse-review-skip` is the
  opt-out. Both paths run the trusted default-branch CLI,
  preserve the secret-free Stage 0 / container-backed focused-validation boundary, post `COMMENT` reviews
  only, and retain JSON plus SARIF for 30 days. This is explicit remote processing: the
  secret-redacted diff and file context leave the GitHub runner for the selected provider. Human
  accepted/rejected judgements, report latency and token usage are gathered during the
  rollout; making the reviewer required needs a separate decision backed by that record.
  Dogfood acceptance is operational evidence, not the Martian offline measurement B8
  requires for the public 85% precision claim.
- **Bound Luna's reply size.** _Added 2026-09-25._ The OpenRouter Luna reviewer requests
  an 8,192-token output ceiling per response, covering hidden reasoning as well as tool
  calls and text. A small live PR consumed 68,153 output tokens before an upstream 429
  ended the review; the step budget alone cannot bound a provider's hidden reasoning.
  Discovery, challenge and reproduction share this ceiling, while reasoning effort,
  privacy routing and other models retain their existing settings. This is a response
  budget, not a whole-review spending limit. Completion validation still prevents an
  unfinished review from being called clean, and provider throttling can still fail a run.
- **Streamed rate limits need time to clear.** _Added 2026-09-24 after the Luna rollout._
  Two live attempts exhausted HTTP-200 SSE 429 retries in roughly ten seconds. Recognized
  statusless SDK 429 errors now use 10/20/40-second fallback delays plus up to 10% jitter,
  capped at 60 seconds per delay. Server retry hints retain precedence; the four-attempt
  budget, cancellation, and refusal to replay committed text/tool calls are unchanged.
  Ordinary HTTP and transport errors retain their existing timing. This gives temporary
  throttling a longer recovery window; it does not guarantee upstream availability.
- **The paid PR key excludes external contributors.** _Added 2026-09-24._ Both model jobs
  use `COPSE_REVIEW_OPENROUTER_API_KEY` only from the `copse-review-models` environment;
  there is no fallback to an organization-wide OpenRouter secret. Its exact-main branch
  policy and required reviewer approval remain in place: after grounding, a maintainer
  approves the pending environment deployment before the model runs. Trusted main workflow
  refs and the owner/Actions-bot dispatch identities are checked before a credential-free
  API preflight and again on each model job, including partial reruns. The preflight
  accepts only owner-authored PRs (user ID `338988`) whose head and base both
  belong to this repository (ID `1274237362`). External authors and forks do not enter
  the protected model job, even if a trusted actor dispatches them. Copse PR reviews
  require the owner actor; a later live PR check verifies head/base identity again before
  model/App credentials enter a step. Luna drops Scaleway credentials, and rollback drops
  the OpenRouter credential. The key's $25/month cap remains an account-side limit.
- **A bounded clean review names its limits.** _Added 2026-09-23 after live review #2737._
  The required `finish_review` coverage attestation stays structured through Stage 5. Forge
  projections surface every material `couldNotVerify` value and reserve plain “No findings” for
  completed turns that attest `Nothing`; unavailable dependency source or command execution is
  therefore visible instead of being collapsed into a false-clean result.
- **Focused validation in GitHub CI.** _Added 2026-09-23 after live review #2737._ Imported
  Stage 0 remains read-only unless a real container is explicitly requested. Copse's findings
  workflows build that cell before credentials enter a step, then let reviewers run the
  smallest project-supported focused test or probe and let Stage 4 execute head/base
  reproducers. The existing read/search/diff tools remain host-side and jailed to the checkout;
  only argv execution crosses into the cell. The ordinary CI workflow builds the same image and
  runs the hostile-fixture conformance test when this surface changes (and nightly), so a broken
  image, network wall, secret wall or trusted-script mount blocks the aggregate gate. The Forgejo
  example remains read-only until its ephemeral runner contract also guarantees Docker isolation.
- **Dependency source inspection stays inside the cell.** _Added 2026-09-23 after the first
  post-merge validation-evidence run._ pnpm's top-level package entries are checkout symlinks, so
  host-side `read_file` must continue to reject them. `read_dependency_file` instead runs fixed
  trusted reader code in the same serialised, secret-free cell as focused commands, rejects paths
  outside `node_modules/` and canonical targets outside the disposable dependency tree, and does not count
  as executable validation. Reviewers are still instructed to run the smallest relevant focused
  test or probe when executable code changed.
- **Structured closure owns the final call budget.** _Added 2026-09-23 after the first
  dependency-enabled dogfood run._ That run reached the right clean conclusion and read the
  installed dependency, but the generic prose finalizer consumed three more calls and its
  forced repair then terminated before `finish_review`. A review role now spends no LLM calls
  on that generic finalizer: it proceeds directly to the bounded closure-only continuation,
  with a one-checkpoint reasoning ceiling. JSON-encoded argv is decoded back to a validated
  string array, including literal control characters that an OpenAI-compatible model can leave
  inside that nested JSON string, and dependency reads accept the package-relative spelling
  models naturally use; neither tolerance introduces a shell or expands the canonical dependency
  boundary. The first post-merge proof on PR #2737 completed through that reserved closure call,
  read jsdom's installed source, ran the focused 4-test selector plus positive/negative esbuild
  probes, used the explicit Scaleway project endpoint, and posted as the Copse GitHub App.
- **Hosted scratch is semantically ordinary workspace storage.** _Added 2026-09-23 after the
  first focused-validation proof._ GitHub jobs pass `$RUNNER_TEMP` as `--scratch-parent`, keeping
  the disposable checkout, `HOME` and `TMPDIR` away from the literal `/tmp` namespace. Product
  tests that intentionally classify machine-global `/tmp` paths therefore see the same path
  semantics in a review cell as they do in normal CI, instead of producing baseline-only false
  failures.
- **Known limit: the dependency store across platforms — resolved 2026-11-22.** The cell
  resolves the offline install from a host-filled store. The GitHub ground jobs prime it
  from the exact contributor lockfile and patch data with `pnpm fetch` in the secret-free
  job; manifests and lifecycle scripts still run only in the isolated cell. A Mac's store
  held darwin builds of platform packages, so a Linux cell's prepare step failed and Stage 0
  reported "not checked". The seed workspace now declares the cell's platform
  (`supportedArchitectures`: linux, the cell's CPU, glibc), so `pnpm fetch` on any host fills
  the store for the cell (`packages/review/src/cell-preparation.ts`, shared by the Actions
  shell and `copse-review pr`). On GitHub's Linux runners that is the platform it always
  fetched. See §Local pull-request shell.

Not in Phase 4: Forgejo focused-validation parity, `bench:review` (Phase 5), and a foreign-diff
gesture in the app (the app reviews the thread's own tree; a "review this pull request"
gesture is a product question for later).

## What Phase 5 delivered

On `main`: the scorer (`packages/review/src/eval.ts`), the harness
(`scripts/bench-review-lib.mts`, `pnpm run bench:review`), the corpus and its baseline
(`benchmarks/review/`, with a README), and the per-PR gate in CI's `bench` job.

- **Precision is the metric, as P6 asks.** A case declares the defects its head carries as
  anchors (path and lines in the head), semantic `claimSignals`, and, where a defect makes
  a Stage 0 check regress, which one; the harness runs the whole pipeline over the case and
  scores only the **surfaced** findings — the appendix and the refuted never reach a human,
  so they never count. An anchored hit needs both an overlapping source range and all of
  the truth's AND-of-OR semantic signal groups. A Stage 0 finding instead hits by the
  declared regression because it anchors at the script that failed, not the defect.
  Equivalent comments form one precision observation and the extras are reported as
  duplicates, so repeated true comments cannot inflate precision, confirmation or
  reproducer counts. Reported beside precision: its Wilson 95% lower bound, recall
  (secondary), duplicate count, reproducer rate, and output tokens per unique confirmed
  finding.
- **The corpus is small and deliberate.** Seven cases, each a two-tree project with a
  `review.config.json` that runs its own test with `node` so Stage 0 needs no install: a
  defect the project's test catches (Stage 0 mints it, a reviewer anchors it, a reproducer
  confirms it); a resource leak no test covers (the challenger is the verdict); a clean
  rename where the mock reviewer's wrong candidate is refuted and dropped; a dropped null
  guard reported by two lenses in different words (one finding after Stage 3, confirmed by
  a reproducer); and a harmless change where a wrong claim the challenger cannot settle
  reaches the human; and two semantic-boundary defects model new image producers that omit
  metadata used by unchanged rendering and trust consumers. The false alarm is deliberate:
  the corpus scores 85.7%, not 100%, so the metric visibly bites, and a change that lets one
  more wrong claim through moves it.
- **Two profiles, one harness.** `--mock` plays each case's `mock.json` through the same
  `ScriptedProvider` the CLI's `--provider mock` uses — deterministic, no model, a few
  seconds — and is the self-test CI runs per PR with `--gate`. A model profile goes through
  the CLI's provider door (`--provider`, `--model` repeatable for an ensemble,
  `--challenger`, keys from the environment). `--no-verify`, `--lenses` and the model list
  are the ablation knobs; `--compare` prints the delta between two summaries, which is how
  Q6 (cross-model ensembling against one model) and "how much does verification buy" are
  read. The manual trusted-default-branch workflow can target one case and a lens set for a
  controlled real-model rerun; every case retains its headless event JSONL beside the report
  so a miss can be diagnosed rather than inferred from its final summary.
- **The ratchet.** `benchmarks/review/baseline.json` is coverage-baseline style. Each entry
  is keyed by evaluator version, provider, reviewer and challenger models, credential-free
  endpoint identity, lenses, verification mode, reviewer and verification budgets, selected
  cases and corpus fingerprint.
  `--gate` fails closed when that exact baseline is absent, when precision drops (the mock
  gets no tolerance, a model profile five points), when true positives fall, when
  duplicates rise, or when tokens per confirmed finding grow past 1.25×;
  `--update-baseline` moves it on purpose. The unit tier runs the corpus too
  (`scripts/bench-review.test.ts`), pinning each case's expected counts, so a pipeline change
  that moves the measurement fails on the PR that makes it.
- **The target is not the ratchet.** `--target-gate` rejects mock profiles and requires
  point precision ≥85%, a two-sided 95% Wilson lower bound ≥85%, recall ≥50%, and no
  duplicates. This is the gate for evidence behind B8; a historical baseline only detects
  regressions and can never substantiate the claim by itself.
- **What is and is not measured.** The mock's 85.7% is a property of the corpus and of the
  pipeline's non-model parts; it says nothing about any reviewer. The corpus is also small
  enough that any model number over it is a smoke figure, not a claim: its five surfaced
  observations give the 85.7% mock score a 48.7% Wilson lower bound, and even a perfect 5/5
  would not pass. Mapping Martian's offline set — or a comparably sized, independently
  labelled real-PR corpus — is the work that makes B8 measurable and is not faked here.

Not in Phase 5: a mapped Martian-offline or equivalent real-PR corpus, and the online track
(Q8). Model-profile baselines remain optional trend records, not claim evidence.

## Phases

- **Phase 0 — Findings schema + Stage 0 + OS-sandbox backend.** ✅ Landed; see above. `@copse/review` as a
  workspace package (B2) with the finding type, the build/test baseline diff for
  TypeScript/pnpm repositories (B5), the `IsolationBackend` abstraction with the existing OS
  sandbox as its first backend (B3), and the hostile-fixture conformance test. No models at
  all; the user's own working tree only. Ships value immediately ("this doesn't compile /
  this test regressed"). Stage 0 _is_ execution, so this is where B1 is proven, before any
  model spend.
- **Phase 1 — CLI shell.** ✅ Landed; see above. `copse review` over a single model, one lens, Stage 0 + 1 + 2 + 5,
  bugs and regressions only (B4), findings JSON and SARIF out (B9). Dogfood on this
  repository's own PRs (B6), reviewing the author's own tree.
- **Phase 2 — Multi-model + verification.** ✅ Landed, except the judge's retirement, which
  moves to Phase 3; see above. Lenses, fan-out, clustering, the challenger
  role, reproducer generation. Retire the comparison judge in favour of per-finding
  verdicts.
- **Phase 3 — App shell.** ✅ Landed; see above. `copse.model-comparison` → `copse.review`;
  findings card; the Changes-view gesture; dismissal persisted; the comparison judge
  retired. This replaced the first-party pack that
  [`hooks-and-feature-packs.md`](hooks-and-feature-packs.md) P5 extracted, so its decisions
  log bound here: decision 15 for the typed chunk the findings card consumes, decision 5 for
  any machine turn a review starts (none does: every review is a human gesture or an agent
  tool call inside an existing turn).
- **Phase 4 — Container backend + foreign diffs + CI shell.** ✅ Landed for GitHub;
  Forgejo focused-validation parity remains. The container `IsolationBackend`, consuming the
  thread-in-container runtime's image and naming in the app (the local-docker provider
  [`copse-cloud-workspaces.md`](copse-cloud-workspaces.md) C1 proposed), which unlocks
  foreign-diff review (B3); then the GitHub workflows with inline comments, opt-in by label,
  and the Forgejo equivalent.
- **Phase 5 — Eval.** ✅ Local harness and gates landed; the external claim corpus remains;
  see above. `bench:review`, an exact-configuration regression ratchet, and a separate
  absolute target gate. Arguably belongs at Phase 2; listed last only because it needs a
  corpus that Phases 1–2 generate.
- **Local pull-request shell.** ✅ Landed 2026-11-22; Apple-hardware proof and the Q11
  measurement remain. See §Local pull-request shell.

## Local pull-request shell

_Added 2026-11-22._ `copse-review pr <number | URL | ref>` reviews one pull request on the
machine it runs on, with no forge API and no Copse service, so that an agent or a hook can
ask for a review and read the answer from disk. The target is a Mac Studio running local
models; nothing in it is Mac-only.

- **Every change is foreign.** The shell always passes `--foreign` and brings its own
  container backend: Stage 0, `run_command` and reproducers execute in network-disabled
  containers whoever wrote the change. B3 is unchanged; the decision here is only that the
  local shell never uses the own-tree exemption, so one path is exercised and measured.
  The review runs in a scratch repository that holds only the head and base commits' history,
  fetched from the caller's clone. The cells mount that repository's git directory, never the
  clone's, so the change cannot read the caller's other branches, stashes, reflogs or config.
  Apple container cells are read back with `container inspect` before anything runs in them;
  a wall that does not read back fails the cell closed.
- **One machine does both CI jobs.** CI splits grounding from findings to keep the model
  key from contributor code. A local model has no key, so the shell runs the CLI's ordinary
  single pass and the diff never leaves the machine. With a hosted challenger
  (`--challenger-provider`) the usual redaction applies to what leaves.
- **Host preparation is CI's, factored out.** Fetch into a private ref namespace
  (`refs/copse-review/pr-<n>/{head,base}`), validate both lockfiles
  (`dependency-policy.ts`), fill the store for the cell's platform, and build
  `Dockerfile.cell` once per Dockerfile digest and cell CPU (`--image` names a prebuilt one).
  `ci/prepare-action.mts` calls the same functions, so the two shells cannot drift on what
  the host fetches. The portable `pnpm` profile admits relative directory dependencies;
  `copse-pnpm` keeps its one reviewed exception.
- **Engines.** Docker and Podman (Docker dialect), and Apple container in its own dialect,
  following the thread-in-container runtime's measured mapping. Apple container has no
  no-new-privileges flag, so every command runs under `setpriv --no-new-privs`;
  `Dockerfile.cell` fails to build without `setpriv` and strips every setuid and setgid bit.
  `COPSE_CONTAINER_ENGINE` (`auto` / `docker` / `podman` / `apple`) chooses.
- **Local models.** A pre-flight reads LM Studio's native catalogue before Stage 0: a model
  loaded with less context than `--budget-chars` needs fails the run in seconds with the
  `lms load … --context-length` that fixes it; a text-only model neither runs `visual` nor is
  offered `view_image`; what the server reported is recorded under the report's `models`.
  Reviewers and challenger take separate routes (`--challenger-provider`,
  `--challenger-base-url`) and reasoning efforts; when every route is local, reviewers run one
  at a time. `bench:review` takes the same challenger routes, so a local pair is measured
  under its exact identity. Each local model's turns keep their history within three quarters
  of its loaded context (the agent loop trims against the previous request's size, so the
  rest is headroom for one step's results), and the pre-flight's required context counts
  that share. The window only trims: review turns pass `conversationPressureNudges: false`,
  so the chat agent's pressure nudges ("Exploration is over", the forced tool-free turn) never
  cut a role's own step budget short (`docs/plans/hooks-and-feature-packs.md`, Known
  implementation traps). `copse-review pr` runs the pre-flight (`--preflight`) before waiting for the
  machine. Model details are keyed by server and id, because LM Link lists one id per device.
- **Answers are kept and reused.** Reports land under
  `~/.copse/reviews/<repo>/pr-<n>/<head>-<settings>/` keyed by head, merge-base, options and
  the reviewer's own revision; asking again answers from the saved report. One review runs at
  a time per machine (`cache/review/review.lock`), and a lock whose holder died is taken
  over. `--time-limit` bounds a run.
- **Only a settled answer is reused.** _Amended 2026-11-23, after testing on a Mac Studio._ A
  run writes beside the saved report and replaces it only when it finishes. A cancelled run,
  one its own `--time-limit` cut short, or one that stopped without a report leaves the last
  answer as it was. A report is reused only when its preparation passed, every check ran,
  and no check is `transient`. Stage 0 marks a check transient when its verdict depends on
  the run, not the code: a checker that ran out of memory or time or was killed, or two head
  test runs that disagreed. A checker that could not start, or a typecheck with no
  diagnostic, fails the same way again, so it is reused. The key includes the engine asked for and the
  cell's limits, but not output-only options. A cell defaults to a quarter of the machine's
  memory (4g to 16g) and half its CPUs (2 to 8); Copse needs about 16g.
- **Nothing outlives a killed run.** Cell containers are journalled, with their engine,
  before they are created. With the machine's lock held, a run removes what an earlier,
  killed run left, containers and scratch alike. A container the engine will not remove in
  time costs no result: it is retried when the cell ends, then named with its removal
  command.

Evidence at landing, on Linux x64 with Docker 29: the hostile-fixture conformance suite against
the real engine (with `setpriv` and the setuid strip in the image); and `copse-review pr` over a
real pnpm project whose `refs/pull/3/head` breaks a test, with the store filled by real `pnpm fetch`,
Stage 0 offline in containers confirming the regression, a scripted reviewer's `run_command`
brokered into a cell, and the second ask answered from the saved report. `pnpm fetch` with the
seed's `supportedArchitectures` fetched `@esbuild/linux-arm64` on an x64 host, and only the host's
build without it.

Not yet shown: the Apple container dialect on Apple hardware (unit-tested against the fake
engine only); bind-mount ownership and speed under macOS file sharing; Copse's own `copse-pnpm`
profile end to end on a Mac; and, deciding whether the shell is worth running, Q11 — whether
a local model carries the reviewer lens. Agents and hooks that start reviews are later work
and fall under [`hooks-and-feature-packs.md`](hooks-and-feature-packs.md), whose decision 5
budgets any machine turn a review starts.

## Non-goals

- Not a merge gate. Advisory, like Fairy.
- Not a replacement for human review.
- Not a linter or a formatter — it defers to the repo's own.
- Not an autofixer in this plan. `remedy` is a suggested patch a human applies; applying
  it automatically is separate work with a separate risk profile.
- Not a hosted service from us. Local-first, provider-agnostic, runs against a local model.
  If this ever runs hosted, the isolation rules in §Execution isolation already cover the
  other tenants' data.

## Competitive position

Compiled 2026-09-03 and re-checked 2026-09-22 against Martian's benchmark description and
the linked vendor posts. Treat vendor figures as indicative, and keep Martian's online and
offline tracks separate, as [`competitive-landscape.md`](competitive-landscape.md) advises.

Built as designed, the reviewer sits in a gap nobody occupies: general-purpose review where
a finding reaches a human only after execution confirmed it or a refutation pass failed to
kill it. Greptile publishes 76.2% on Martian's online track. B8 deliberately targets the
separate offline track, so that figure gives context but is not the baseline to beat.

**Three groups.**

- **Hosted incumbents** — CodeRabbit, Greptile, Cursor Bugbot, GitHub Copilot, Codex,
  Gemini, Qodo, Anthropic's managed Code Review. All judge without executing. Bugbot runs
  eight parallel passes with majority voting and a validator model, the nearest thing to
  our ensemble, but nothing runs the code. Copilot review now runs on Actions runners yet
  restricts its tool calls to read-only. Codex Security reproduces an issue in a sandbox
  before surfacing it — our Stage 4 exactly — but only for security findings and only on
  their cloud; whether plain Codex review executes is unconfirmed. Anthropic's managed
  review dispatches parallel specialised agents, which is our lenses idea shipped as a
  service at roughly ten times Bugbot's price.
- **Local and self-hosted** — Qodo's PR-Agent is now a community-maintained legacy project;
  the rest is diff-in-a-prompt Actions pointed at Ollama, or Alibaba's rules-plus-LLM
  `open-code-review`. This slot is open, and running a serious pipeline against a local
  model with zero data egress is what Copse already is.
- **Multi-model consensus tools** — Star Chamber, claude-consensus, ensemble. They fan out
  and synthesise with no execution; the commentary around them already argues that
  vote-counting compounds correlated error and refutation is what is needed. That is this
  design, so it is a citable framing rather than a competitor.

One sharp point: [`competitive-landscape.md`](competitive-landscape.md) lists Copse's
two-model comparison as unusual among desktop agents. Against PR reviewers it is commodity.
The same feature is a differentiator in one category and table stakes in the other.

| Axis                      | Field today                                   | This design                                                     |
| ------------------------- | --------------------------------------------- | --------------------------------------------------------------- |
| Verification by execution | Codex Security only, security findings        | Every finding, any class                                        |
| Ensemble                  | Bugbot: 8 passes, one vendor, validator model | Cross-vendor, challenger scored on refutations                  |
| Local model, no egress    | PR-Agent, DIY Actions                         | First-class shell                                               |
| Codebase context          | Greptile's graph, Copilot's agentic explore   | Diff plus neighbourhood; Copse semantic search not yet wired in |
| Learns from dismissals    | CodeRabbit learnings, Bugbot rules            | Suppression only                                                |
| Forges                    | CodeRabbit four, Bugbot GitHub only           | GitHub and Forgejo                                              |
| Setup                     | Two clicks                                    | Isolation backend plus build commands                           |
| Latency                   | Bugbot about 90 s                             | Minutes, bounded by the test suite                              |
| Benchmark presence        | Martian ranks 13–17 tools                     | None                                                            |

Published numbers for context (different tracks, dates and metrics; they are not one
comparable leaderboard):

| Tool                 | Precision       | Recall | F1              | Context                         |
| -------------------- | --------------- | ------ | --------------- | ------------------------------- |
| Greptile, July 2026  | 76.2            | 50.6   | 60.8            | Martian **online**; vendor post |
| Qodo                 | 62.3            | 66.4   | 64.3            | Martian; vendor post            |
| CodeRabbit, Feb 2026 | 49.2            | 53.5   | #1 F1 at launch | Martian; vendor post            |
| Cursor Bugbot        | 70%+ resolution | —      | —               | vendor-specific metric          |
| GitHub Copilot       | 71% actionable  | —      | —               | vendor-specific metric          |

Martian's offline track instead fixes 50 real pull requests and 173 golden comments and
uses a semantic judge. Results from the live online track cannot establish the offline B8
claim, and neither can this repository's seven synthetic cases.

Greptile's online point estimate implies roughly one wrong or ignored comment in four in
that setting; it does not transfer to the offline track. Price floor for context: Gemini
free, GitLab Duo about $0.25 per MR, Bugbot about $1.20 per review, Anthropic managed review
in the tens of dollars.

**Where this design is weaker.** Table stakes it lacks: inline suggested
changes, one-click fix, learnings, four-forge support, two-click install. Cost, because
verification is the expensive stage. Latency, because ninety seconds is unreachable if the
suite runs. Codebase context, where Greptile's graph is a real advantage on large repos. And
the moat is copyable: Copilot already sits on a runner and chose read-only, and that is a
switch they can flip.

### Questions the position raises (Q)

Numbered Q1–Q16 to match the working list; answered ones say so.

**Positioning**

1. **Q1 — Who is the customer?** OSS maintainers with AI policies like FFmpeg's, regulated teams
   that cannot send code out, or Copse users. Each picks a different first shell.
   Recommendation: OSS maintainers and local-first teams — the segment is unoccupied and
   the Fairy lineage is a story. **Decided (B6):** OSS maintainers are the main consumer;
   Copse dogfoods first.
2. **Q2 — Is "only what we proved" the pitch, at the cost of recall?** Recommendation: yes.
   Precision is where the field is weakest and the benchmark rewards it directly.
3. **Q3 — Opt-in per PR or always-on?** Fairy is opt-in; every incumbent is always-on. Opt-in
   risks recreating Problem 1. Overlaps D3.
4. **Q4 — Narrow or broad?** Bugbot proves narrow works commercially. Recommendation: bugs and
   regressions only; defer summaries. **Decided (B4):** bugs and regressions first.

**Proof**

5. **Q5 — What precision makes us credible?** Recommendation: above 85% on Martian's offline
   track before any public claim. The pipeline is open source, so we can run it ourselves.
   **Decided (B8):** 85% is the aim, with the confidence, recall and duplicate conditions
   recorded in B8; the local smoke corpus is not that measurement.
6. **Q6 — Does cross-vendor ensembling beat single-vendor multi-pass?** Unknown and testable;
   the first ablation for `bench:review`.
7. **Q7 — What fraction of findings can execution settle?** If under half, the challenger pass
   is the product and the reproducer is a bonus.
8. **Q8 — How do we get on the online track?** It measures tools deployed on live OSS PRs, so
   distribution precedes measurement.

**Economics**

9. **Q9 — Cost per review and who pays.** Budget cap, staged escalation, and a free Stage 0 tier
   are the levers.
10. **Q10 — Latency target.** What is acceptable for an invited reviewer versus an always-on one?
11. **Q11 — Can a local model carry the reviewer lens**, with a frontier model reserved for the
    challenger? That decides whether local-first is real or marketing.

**Security**

12. **Q12 — The sandbox for untrusted PRs — decided.** Binding decision B1: isolated and
    ephemeral, agents never touch sensitive data. Design in §Execution isolation. The
    CodeRabbit RCE (an unsandboxed RuboCop, a malicious config, the App key, a million
    repositories) is the reference incident.

**Product gaps**

13. **Q13 — Codebase context.** Wire Copse's semantic search into Stage 1, or accept the gap on
    large repos?
14. **Q14 — Learnings.** CodeRabbit-style prompt learning from dismissals, or suppression only?
    Privacy implications for the local-first customer.
15. **Q15 — Interop.** Emit SARIF so findings land in GitHub code scanning and any SAST
    dashboard. Cheap, and no competitor leads with it. **Decided (B9):** SARIF, with the
    alternatives weighed there.
16. **Q16 — Ecosystems.** Stage 0 needs build and test detection per language. FFmpeg is C and
    make; Copse is TypeScript. **Decided (B5):** TypeScript with pnpm only, for now.

Sources: [Martian Code Review Bench](https://codereview.withmartian.com/) ·
[Greptile on Martian](https://www.greptile.com/content-library/greptile-martian-code-review-benchmark) ·
[Qodo on Martian](https://www.qodo.ai/blog/qodo-ranked-1-ai-code-review-tool-in-martians-code-review-benchmark/) ·
[CodeRabbit on Martian](https://www.coderabbit.ai/blog/coderabbit-tops-martian-code-review-benchmark) ·
[Bugbot 2026](https://weavai.app/blog/en/2026/05/12/cursor-bugbot-2026-review-ai-bug-detection-autofix/) ·
[Copilot agentic review](https://github.blog/changelog/2026-03-05-copilot-code-review-now-runs-on-an-agentic-architecture/) ·
[Copilot MCP read-only](https://github.blog/changelog/2026-07-29-copilot-code-review-agent-skills-and-mcp-now-generally-available/) ·
[Codex Security](https://help.openai.com/en/articles/20001107-codex-security) ·
[Anthropic Code Review](https://alphasignalai.substack.com/p/anthropic-releases-code-review-that) ·
[PwnedRabbit, Endor Labs](https://www.endorlabs.com/learn/when-coderabbit-became-pwnedrabbit-a-cautionary-tale-for-every-github-app-vendor-and-their-customers) ·
[Star Chamber, Mozilla.ai](https://blog.mozilla.ai/the-star-chamber-multi-llm-consensus-for-code-quality/) ·
[Three Models Agreed](https://www.digitalapplied.com/blog/cross-model-review-consensus-verification-2026) ·
[Alibaba open-code-review](https://github.com/alibaba/open-code-review)

## Open decisions (D)

1. **D1 — Name.** Working title only. It wants a real one before Phase 1, since it becomes a
   package name, a binary name and a bot identity. **Decided (B7):** Copse Reviewer.
2. **D2 — Does Phase 0 ship inside Copse or as the standalone package from day one?**
   Recommendation: the package from day one, consumed by Copse — retrofitting the boundary
   later is how the boundary rots. **Decided (B2):** the package from day one.
3. **D3 — Default trigger in the app.** Recommendation: explicit gesture only, no
   automatic-per-turn mode at all. Deleting the auto path is a simplification, not a
   regression, given Problem 1.
4. **D4 — Does the reviewer get its own repository?** Deferred by request. The `@copse/review`
   boundary is what keeps the option open at low cost.

### Candidate preservation and bounded investigation (2026-09-24)

A reviewer records a concrete suspected defect with `record_suspicion` before investigating it.
The immutable ledger is review data, not published findings. `finish_review` must resolve every id
exactly once: link to a structured finding, refute with specific counterevidence, or leave unresolved
and name the id in `couldNotVerify`. Missing evidence or exhausted budget cannot refute a suspicion.
Closure validation is atomic; a rejected disposition cannot partially publish findings. Dispositions
remain auditable in the tool events. This makes omissions detectable; it does not independently prove
that a model's counterevidence is correct or capture suspicions it never records.

For review budgets of at least six steps, up to three steps (at most one third) are reserved inside
the existing `maxSteps` for focused investigation of recorded suspicions. They run before the existing
three-call protocol repair, with the same tools, execution cell and permission policy. The reserve
only runs while completion is missing and the ledger is nonempty. Cancellation and provider errors
remain terminal. Protocol repair receives the ledger and cannot silently discard it. This is a bounded
phase of the same review turn, not product auto-continuation or a change to hook budgets.

### September 24: reviewer startup

PR and nightly ground/findings checkouts retain full Git ancestry of the reviewed head
and base but use `filter: blob:none` to omit historical file contents. (November 8: the
nightly and summary checkouts are shallow and unshallow only the head and base refs they
diff, instead of `fetch-depth: 0`'s every branch and tag; nightly ground's checkout keeps
no history because its cell makes its own clone.) Trusted code is checked
out normally; materializing the exact head and merge-base worktrees hydrates their
contents on the host before commands run in the network-disabled cell. No shared
writable cache, broader credentials or change to the protected environment is involved.
The original Luna PR #3003 findings job spent 41 seconds in checkout, 11 seconds
installing the reviewer and 35 seconds preparing validation (about 28 seconds building
the container). A local filtered clone plus both exact worktrees took 20.7 seconds
and 131 MiB of packed Git data; the full-clone comparison exhausted the local disk,
so this is a feasibility measurement, not a controlled CI speedup claim. Full Stage 0
checks, queue/approval time and model time are separate costs.

### September 24: tolerate irrelevant closure metadata

The same-head Luna retest (35996064428) reduced findings-job setup from 100 to
65 seconds and posted the resize defect, but failed its final attestation: four
closure attempts included `findingIndex: 1` on a refuted suspicion. The local
provider normalizer did not make this field required. Refuted/unresolved dispositions now strip
irrelevant finding-index metadata before validation; reported/duplicate links,
complete disposition coverage and explicit unresolved uncertainty remain mandatory.
Counterevidence must contradict the recorded claim rather than a stronger paraphrase.
This preserves the evidence checks while avoiding repeated model calls to remove a
field that cannot affect the disposition's meaning.

### September 24: readable comments and supported test execution

PR comments lead with the concrete problem and a plain confirmation status. Evidence,
model metadata and supporting reasoning move into collapsed details; the review body
keeps incomplete-review and missing-check warnings visible. Reviewer claims should name
the trigger and effect in plain language, leaving implementation detail in the explanation.

The last completed Luna run spent 86 seconds preparing the job, then 493 seconds reviewing.
Checkout was only 10 seconds of setup. It made three serial model passes and 82 tool calls;
the reproducer used 30 read/search calls without writing a test. `write_reproducer` now
offers `argv: ["copse-test"]`: a trusted esbuild/Node test adapter passed as literal argv
to the existing cell on both revisions. It bundles local TS imports using each checkout's
tsconfig and keeps compiled output under that checkout for dependency resolution. It does
not install dependencies or execute reviewed code on the host. Custom argv, shell policy,
offline/credential-free boundaries, and mandatory differential-proof audits are unchanged.
The prompt directs an early small test rather than open-ended setup research; role budgets
remain unchanged. This removes an observed source of wasted work, not a guaranteed latency
reduction. Each role now records total wall time, tool wall time (overlap counted once), and
the remainder for model calls/retries/orchestration so the next live run can measure it.

### September 24: two concurrent verifications and actual hosting providers

The protected PR workflow now opts into `--verify-concurrency 2` (the CLI keeps
1 as its compatibility default). Repository variable `COPSE_REVIEW_VERIFY_CONCURRENCY`
can restore 1 without a workflow edit; invalid values are refused. A bounded worker pool processes findings in
priority order. Each finding still runs its reproducer before its own challenger
and keeps the mandatory behavioral-proof audit. Stable turn IDs and result order
are allocated before workers start. Cancellation stops queued findings; all active
workers settle before the shared cell can be destroyed.

This overlaps model investigation and model waiting. It does not parallelize
commands in a shared checkout: one tool queue covers every verification tool,
including each reproducer's prepare/write/head-run/base-run/base-cleanup sequence.
Each concurrent finding must use its own root-level `.copse-review/finding-N-`
filename prefix; a mismatched path is refused before writing or executing. Relative
imports keep their prior depth. The existing credential-free, offline cell and
all owner/key/environment checks are unchanged. This is collision prevention in
the existing shared cell, not separate OS isolation for each finding's code.

Hosting provider names are read from successful response metadata, bounded to a
short plain label and passed with per-stream usage through secret redaction. The
review report retains the observed names for each role and puts their union in
collapsed details. Absent metadata remains unknown; the `openai/` model prefix is
never used as hosting evidence. This is additive accounting only: no changes to
agent-loop budgets, hooks, continuations, routing, model choice or retry delays.

The sequential baseline (run 36015789351) took 697.7s for two findings: 618.2s in
model calls/waiting, including 135.4s of scheduled waits after ten streamed 429s,
44.4s in tools and 35.2s elsewhere. The second finding's two passes used 148.3s,
which is an overlap opportunity, not a promised saving under increased load.
Compare the subsequent protected live run's elapsed time, per-turn overlap,
provider metadata, retry count and proof quality before claiming a speedup.

### Freeze review source before execution (September 2026)

Materialisation now copies the head, including intentional tracked and untracked author
changes, to a separate input directory before any preparation or checks run. The directory
is a sibling of the execution scratch directory and is never mounted writable into the
cell. Context, instructions, test discovery, model source/search/diff reads and finding
anchors use that snapshot; commands and reproducers retain the writable execution copies.
Cleanup removes the snapshot with the review. This prevents a formatter, test or hostile
check from rewriting what the later reviewer sees. It does not turn the explicitly
unisolated host backend into a security boundary.

Posted model prose preserves only complete code spans on one line and escapes other
backticks, backslashes, HTML and mentions. Multiline or unmatched delimiters cannot expose
an HTML comment or start a fence that consumes the rest of a finding. This deliberately
normalizes malformed/multiline code formatting while retaining ordinary inline code.

### Pull request conversation and images (2026-09-26)

Stage 1 always meant to include "where a PR exists — its description and review history";
it now does, and images come with it. The motivating case is automation that posts
screenshots to a pull request — this repository's before/after table of changed reference
screenshots — which nobody reviewed unless a human opened each pair. The design keeps
nothing specific to one repository or one bot.

- **Reading.** `--read-pr github|forgejo` (with `--repo` and `--pr`) reads the description,
  the discussion, submitted reviews with their state, and inline review comments with their
  file and line, through the forge's REST API (`pr-conversation.ts`). Copse Reviewer's own
  reviews, current or superseded, and their inline comments are skipped so it never
  corroborates itself. Bots are labelled but not filtered: automation is often the author
  of the most useful evidence. Entries are capped individually and in total, dropping the
  oldest discussion first and never the description. A public repository needs no token.
  A failure to read leaves the review running on the diff alone and says so.
- **Images are addressed, not inlined.** Every markdown or HTML image in the conversation
  is replaced by a handle (`[image img-3]`) and listed in an index with a label. An image in
  a table row is labelled by that row's text and its column header, which is how
  before/after tables read whoever posts them (`settings.png — After`); elsewhere the alt
  text or file name labels it. The same URL keeps one handle.
- **`view_image`** is a reviewer tool, so the challenger and reproducer inherit it. It shows
  a conversation image by id, or an image file the change adds or modifies by path on head
  (the frozen snapshot, like `read_file`) or base (the merge-base blob from the object
  database, which executed code cannot rewrite). It accepts PNG, JPEG, GIF and WebP by
  magic bytes, up to 5 MB, and at most twelve images per role, since each is resent with
  every later model call. Results travel as the agent loop's existing `ToolResultImage`,
  so no provider changed.
- **Fetching is the security-relevant part (P7).** The model names an id, never a URL, so
  it cannot direct a fetch anywhere the conversation did not already point. Fetches are
  https only, from the forge's own hosts (plus `*.githubusercontent.com` on GitHub) or hosts
  the caller passes with `--image-host`, and every redirect hop is re-checked. Hosts match
  on port too: the forge's origin keeps its own port, and every other allowed host is
  reachable only on the default HTTPS port, so `github.com:8443` is refused. The forge
  token goes only to the forge's API: a same-repository GitHub raw or blob link at a commit
  is read through the contents endpoint, which also serves a private repository; everything
  else is fetched without credentials. On Forgejo the token accompanies same-origin
  requests only. Reading uses `COPSE_REVIEW_READ_TOKEN` when it is set, else the forge
  token; CI passes the job's read-only `GITHUB_TOKEN` there, so the App's write token is
  sent only with the review post. A body is read as a stream and cancelled once it passes
  5 MB, whatever its `Content-Length` says. The conversation text is wrapped as external
  content, and the prompt says a claim made there is not evidence.
- **The `visual` lens** looks only at what users see: changed image files compared base to
  head, and conversation images. It anchors a regression at the style, markup or
  component lines that cause it, or, failing that, at the test or story line that captures
  the image. Pixel noise, font hinting and changes the description asks for are not
  findings. Beside other lenses it is skipped when there is no image at all, in the CLI
  and in the app, so enabling it costs a turn only on changes with something to look at.
  `visual` findings are not in `REPRODUCIBLE_CLASSES`; Stage 4 challenges them, and the
  challenger's brief lists the same images.
- **In CI** both review workflows pass `--read-pr github`, and the default lenses become
  `correctness,visual` (`COPSE_REVIEW_LENSES` still overrides). This repository's
  screenshot comment links `github.com/<repo>/raw/<sha>/…`, which resolves through the
  contents API with no extra host. When an OpenAI-compatible server refuses images, the
  provider retries with a placeholder in their place (`dropImageContent`), so a text-only
  model is told it could not see them rather than failing the turn.

Not done here, deliberately:

- **Trigger on the screenshot comment.** A review runs when a pull request opens or is
  labelled; the screenshot comment arrives after CI. Re-adding `copse-review` picks it up.
  Dispatching a review from `publish-screenshot-candidates.yml` would re-post the whole
  review, and a visual-only run would supersede the earlier correctness review's comments
  (`supersedeEarlierReviews` keys on identity, not lens). That needs a per-lens review
  marker first.
- **Image evidence on a finding.** A visual finding names the images it compared in its
  reason. An `image` evidence kind, rendered inline in the forge comment and the findings
  card, would change the persisted findings-card contract and the card's DOM, so it is a
  separate change with its own visual evidence.
- **Pulling a pull request's conversation into the app.** The app reviews a thread's
  checkout and knows no pull request number; its GitHub backend reads comments for the PR
  panel but is not wired to the reviewer.

### PR description summary (2026-09-26)

Bugbot and similar reviewers keep a short summary at the bottom of the pull request's
description: a risk level with one sentence of reasoning, an overview of what the change does,
and a footer naming the commit, between HTML-comment markers so each run replaces it in place.
Reviewers read it before the diff. Copse Reviewer now does the same, under B4 as amended.

- **Shape.** `packages/review/src/pr-summary.ts` renders a `> [!NOTE]` block between
  `<!-- copse-review-summary -->` and `<!-- /copse-review-summary -->`: **Low**, **Medium**
  or **High risk** and the reason, **Overview** as up to five points, and a footer naming the
  commit and, when a review accompanies it, how many issues that review reported.
- **Ownership.** Only the block the tool wrote is replaced: the last start marker whose next
  marker is the end marker, each a whole line outside fenced code, with exactly the rendered
  shape between them and a hidden digest line that still matches that text. A marker quoted
  in prose or a code fence, a marker pair the author wrote, or a block the author edited,
  even one reworded sentence, is the author's text and is kept, and a new block is appended
  at the bottom. Nothing else in the description changes.
- **Generation.** One tool-free model turn over the Stage 1 context that must end in
  `write_summary`, with one repair turn if it ends in prose. The prompt tells the model to
  describe, not review. It reuses the review's model route; it adds no new trust boundary.
- **Grounding.** The model proposes the level; evidence can only raise it. A surfaced high or
  critical finding makes it High, a medium-severity finding makes Low into Medium, and the block
  says why. Low-severity findings remain visible without raising the risk. Stage 0's regressions
  are findings, so they count according to their severity.
- **Inertness.** Every model-written line goes through the same `inertMarkdown` as review
  comments and is flattened to one quoted line. `<` becomes `&lt;`, so a diff that steers
  the model cannot forge the end marker, hide the author's text or mention anyone.
- **Freshness.** The review runs when a pull request opens or becomes ready. The summary runs
  on every push too, through `review-summary.yml` (`--summary-only`: read-only checkouts, no
  Stage 0, nothing executed). The findings job also passes `--post-summary`, so a finished
  review rewrites the summary with its evidence. Every write first reads the pull request and
  skips when its head is no longer the summarised commit, so a slow review cannot overwrite
  a newer push's summary. A summary-only run also skips when a full review has already
  summarised the same commit, so a push-time summary that finishes late cannot discard the
  review's evidence.
- **No CI re-run.** CI subscribes to `edited` for base retargets, so a description edit
  starts a whole CI run on the unchanged head. The push-time summary therefore edits with
  its job's own `GITHUB_TOKEN` (`pull-requests: write` on that job only), because GitHub
  starts no workflow run for an event that token causes; with the App token, every push cost
  two full CI runs. The findings job still writes as the App, once per full review, so a
  review still costs one extra CI run.

  **2026-11-13 — separate full-review summary publisher.** The full-review model job
  retains its read-only workflow token for conversation and image reads. Its App token
  still posts findings, supersedes reviews and applies feedback labels. The trusted CLI
  now exports the already rendered, evidence-grounded summary as bounded inert data for
  a separate model-free publisher; it does not PATCH a description from that job. The
  publisher has only its own workflow token with PR write and artifact read access, no
  model/App credentials and no contributor checkout. It checks the exact same-run
  immutable artifact ID, producer ZIP digest and payload digest, decodes a versioned
  size-limited payload against the authoritative authorized request, and derives the
  target only from that request. Before merging into the freshly read author body it
  rechecks exact head/base, open state, draft consent and opt-out. Authentication or
  identity failures stop publication without App fallback. Publisher-only reruns use
  the successful producer artifact ID; full or findings reruns produce a new immutable
  artifact. Ordinary CLI and Forgejo publication defaults remain unchanged. This extends
  the workflow-token metadata-event suppression policy to full-review summary PATCHes
  without broadening the model job read-context credential. Feedback-label events
  retain their existing App semantics; required CI aggregates are unchanged.

  **Failed-review handoff.** As before deferred publication, a summary successfully
  rendered before a review's nonzero exit remains publishable. Identity and upload
  steps use explicit non-cancellation guards, validate a bounded regular file against
  the authorized request and emit no artifact for an absent summary. Invalid files
  fail closed. A failed producer with a valid artifact can feed the model-free
  publisher; the review job remains failed. Canceled producers and canceled workflows
  do not publish. No `continue-on-error` or App fallback masks a failed review.
  Every reusable caller must grant the publisher's `actions: read` ceiling before
  updating its pin, even when summaries are disabled; the model-context token remains
  read-only in the protected Copse job.

- **Limits.** The forge has no conditional update for a description, so an author's edit
  landing between the read and the write is lost, as is the earlier of two runs that write
  within the same round trip. A tool that
  replaces the whole description (`gh pr edit --body-file`) deletes the block until the next
  push. The trigger acts only on the owner's own pushes, so after a bot or another identity
  pushes, the summary names the older commit until the owner pushes again.
- **Not read back.** `--read-pr` (§Pull request conversation and images) drops this block
  from the description before Stage 1 sees it (`summary-block.ts`), so the reviewer never
  reads its own summary as the author's intent. A block the author wrote or edited is kept.
- **Calibration.** `pnpm run bench:risk` scores the risk level against what happened to each
  change after it merged (reverts, later fixes that blame it, `main` CI), over a hand-ruled
  corpus in [`benchmarks/review-risk/`](../../benchmarks/review-risk/README.md). Its first
  results (2026-09-27, posted ratings only) and a proposed rubric are there; the rubric is
  unchanged until a model A/B supports it.

### October 10: comment-requested container follow-ups

The review-only pipeline shipped in #2849 and automatic same-repository reviews restored in
#3604 did not implement a comment-to-edit loop. `copse-follow-up.yml` adds a separate
**PR conversation comment** entry point on the default branch:

- `@copse-review fix comments` collects the discussion, submitted reviews and inline review
  comments, then asks the existing hardened thread container to address actionable feedback.
- `@copse-review fix <specific instructions>` scopes the edits more narrowly; subsequent lines
  can supply details.
- `@copse-review rebase` carries both the exact PR head and current base commit into the guest,
  where the agent rebases and resolves conflicts. An unfinished Git operation cannot be exported.

Each comment starts a fresh bounded run using the current PR head and discussion. It does not
resume a model session. Inline review replies, issue comments outside PRs, edited commands,
quoted mentions, fork PRs and non-owner requests do not trigger supported follow-ups. The existing
protected profile remains owner-only: repository ID 1274237362, actor/comment author/PR author
338988, the same owner as rerunning actor, and current repository write permission. `copse-review-skip` prevents edits. An explicit
command is sufficient on a draft PR. Commands do not change automatic review behavior.

The workflow installs and executes trusted default-branch tooling only. PR code, dependency
installation and checks run inside the existing hardened container. Provider inference stays on
the host. GitHub credentials never enter the guest. The default registry/release egress allowlist
supports public dependencies; dependencies needing authentication remain unavailable there.
Runs have a 35-minute, 500,000-token and 100-step budget.

Publishing is a separate host step, after container teardown. It requires a completed, contained,
clean-start run, no pending approvals, successful carry-out and no secret-canary/cleanup failure.
The host checks the original comment again and refuses changed/deleted commands, closed or
retargeted PRs, changed head/base SHAs and newly opted-out PRs. Fixes must descend from the
captured head; rebases must include the captured base. Workflow/action changes are not published.
All pushes use an explicit expected-head lease; only a rebase may rewrite history. No commits
means no push. The Actions job summary links a published commit; failures remain visible in the
Actions run. Posting another command retries against the latest head.

Deployment requires this workflow on the default branch, the existing `copse-review-models`
environment and provider configuration (`COPSE_REVIEW_API_KEY`, or `SCW_GENERATIVE_API_KEY`
with `SCW_DEFAULT_PROJECT_ID`; `COPSE_REVIEW_MODEL` and the OpenAI-compatible
`COPSE_REVIEW_BASE_URL`/`SCW_GENERATIVE_API_URL`). The CLI uses the OpenAI-compatible API;
a non-compatible reviewer provider needs a compatible endpoint for this workflow. The
`RELEASE_APP_ID`/`RELEASE_APP_PRIVATE_KEY` installation must additionally grant **Contents:
read and write** and **Pull requests: read** for this repository. PR conversation comments
are covered by the pull-request permission. Its token is
minted only after the guest stops. App-token pushes start normal PR CI; a workflow-token fallback
would suppress CI and is intentionally absent. Existing environment approval rules still apply.

Validation must cover authorization and reruns, context collection, concurrent head/base changes,
failed/partial runs, divergent-base carry-in, conflict completion, and lease-protected publication.
A live paid-model Actions run remains a deployment check; unit coverage does not establish it.

### October 11: resolve verified Copse findings after follow-up edits

A successful `fix` follow-up (including a clean no-op) starts a separate verification job at
its published head. Rebase-only commands do not close findings. A fresh container receives
unresolved threads whose root author and parent review author are the Copse release bot and
whose review is recognized as a current or historical Copse review. Human-authored threads, threads with human participation,
and truncated comment histories are excluded. Outdated lines are not evidence of a fix.

The verifier must leave product files unchanged and write only its verdict JSON. Addressed
findings need source quotes that the trusted host checks against the exact published commit,
plus relevant checks reported as passed by the independent verifier. Uncertain findings,
unavailable/failed checks, malformed output, incomplete runs, deferrals, and cleanup failures
cannot authorize resolution. These are model-assisted judgments, not a proof of correctness.
At most 20 eligible threads are considered per command; others remain open.

The editing job's token is revoked when that job finishes. Only after verifier teardown and
host validation does the verification job mint a separate App token with Contents read and
Pull requests write. The host rechecks the unchanged owner command, permissions, PR head/base,
opt-out and thread snapshot, posts the fixing commit and verification evidence, then rechecks
before resolving. New human replies or changed threads remain open. GitHub has no atomic
expected-head condition on `resolveReviewThread`; a very small race remains after the last
check. No merge or screenshot acceptance is performed. Conversation comments and historical
review summaries are retained. Verification failure never rolls back an already-pushed fix.

### October 20: instructions from the merge-base, and `REVIEW.md`

Stage 1 read `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING.md` from the frozen head snapshot, so a
pull request could rewrite the rules it was reviewed against. It now reads them, and a new
`REVIEW.md`, from the merge-base commit in the object database, which executed code cannot rewrite.
Only regular files count; a symlinked or submodule entry is skipped, as the checkout read refused
it. `REVIEW.md` comes first, as the file a repository writes for its reviewer. The opening message
says the files come from the merge-base, and that a change's edits to them are part of the diff
under review, not instructions. The per-file cap stays 6,000 characters. This repository's
`AGENTS.md` was 11,349 bytes and was cut around its "State and permissions" section; it is now a
short rule list that points into the docs and fits in full. The same rule is Anthropic's Code
Review's: `REVIEW.md` from the base branch, never from the pull request.

A change to these files takes effect from the next pull request after it merges. Reviewing a
pull request whose purpose is to change them uses the old version, by design.

### October 25: checker failures and linked review history

Checker termination, resource exhaustion, timeout and unavailable command/setup are inconclusive,
not confirmed product regressions. Stage 0 preserves the termination signal, recognizes conventional
shell signal exits (including 134 and 137), and requires a TypeScript diagnostic for a type finding.
An inconclusive head does not spend another execution on base or test confirmation. An inconclusive
base cannot prove that a genuine head failure is new. Ordinary compiler diagnostics and stable test
failures still use the existing differential rules. This is a confidence boundary, not a claim that
resource exhaustion cannot be caused by code: a model can investigate and establish a separate
causal finding. Imported legacy reports receive the same downgrade and lose the corresponding
automatic Stage 0 findings; independently raised model findings are retained. No report-version bump
is needed: the signal is optional for older reports.

_Amended 2026-11-22:_ "unavailable command/setup" means the checker itself did not start. A test
run that printed its own complete failure inventory (`COPSE_TEST_FAILURES_V1`) did start, so a
missing tool in one of its tests (`spawn bwrap ENOENT` from a sandbox test, `spawn ps ENOENT` in a
slim cell) no longer marks the whole suite inconclusive. Base runs, and the two inventories are
compared test by test as for any stable failure; a failure present on both sides is not a finding.
Exit 126/127 and pnpm's missing-script errors without an inventory remain setup failures. Found
reviewing Copse itself in an Apple container cell, where the suite ran for eight minutes and was
reported as "could not start".

_Amended 2026-11-23:_ the same holds for a test run whose reporter finished and printed that its
inventory was unavailable. It started, so it is a failed check without a list, never inconclusive:
head is confirmed, base runs, a passing base confirms the regression, and a base that fails too
leaves it `undetermined` with that reason. A one-day interim rule that called such runs
inconclusive skipped base and hid a real regression (a head that broke a test file's import), so it
was withdrawn. To make the list complete in cells that lack a tool, tests cancelled by a failed
enclosing suite are now accounted for by that suite's identity (see the inventory contract above).
Those tests never ran on base, so their absence from its list proves nothing: a head failure inside
a suite or file that failed on base (its name begins with that suite's name and `>`, or the file
failed as a whole) is not compared. It is never a finding; it leaves the check `undetermined`
unless another failure is new, and the coverage gap names how many were not compared. Base runs
once and head twice, so a single flaky `before` hook on base would otherwise confirm a regression.

GitHub conversation collection retains each prior Copse inline finding with its original commit,
location, URL and latest three replies as one bounded historical entry. Conversation trimming drops
that whole entry, never just its claim. Full Copse review summaries remain excluded to avoid
self-corroboration. Bot authorship and a recognized review body identify this history; a human copy
of the marker is ordinary review data. Missing parents and omitted replies are explicit. REST does
not supply thread resolution here, so it is explicitly unknown; neither an outdated line nor a
reply proves a fix. Forgejo retains its existing conversation behavior; linked inline history is
currently GitHub-only. Findings folded into full review bodies have no inline parent/reply link and
are not recovered by this mechanism.

Reviewer and challenger prompts require reachable triggers, causal novelty, evidence addressing
historical rebuttals, and platform API grounding. Security challenges identify existing authority
and any additional capability across the actual process/sandbox boundary. Missing coverage alone
is not a finding. Historical claims and replies stay inside the external-content envelope: they
cannot issue instructions, independently corroborate themselves, or automatically suppress a bug.
The app renders an inconclusive check with a question mark and a verification caveat rather than
calling a no-finding report clean. Prompt contract tests do not measure real-model precision.
