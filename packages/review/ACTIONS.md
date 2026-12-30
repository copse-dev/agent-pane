# Copse Reviewer on another repository

The reusable workflow runs entirely on the adopter's GitHub-hosted runners.
It calls two Actions on separate runners: credential-free grounding, then model
review and publishing. There is no Copse server. Mention commands and code edits
are not part of this initial release.

## Supported projects

The first portable shell targets public github.com TypeScript projects using npm,
with a root `package-lock.json` (v2 or v3). Every dependency must resolve to an
integrity-pinned HTTPS tarball on `registry.npmjs.org`; local/workspace links, git
dependencies and private registries are rejected. Private repositories, monorepo
workspace links and a general portable pnpm shell are follow-ups. Copse itself uses
this same workflow with the restricted `copse-pnpm` preparation profile.

The Action fetches only validated registry tarballs on the trusted host. It
does not execute a contributor manifest, `.npmrc`, install script or check there.
Installs, checks and model-requested verification execute in network-disabled
containers with a read-only root and scrubbed environment. Each checkout gets a
private writable copy of the read-only dependency cache. Lifecycle scripts are
disabled during installation; a project requiring native dependency builds needs
a separately reviewed preparation policy before adopting this shell.

## Installation

1. Add a repository secret `COPSE_REVIEW_API_KEY` containing an OpenRouter key.
2. Add both workflows below on the repository's default branch. Replace both occurrences
   of `REVIEWER_SHA` with the same reviewed full 40-character Copse commit SHA.
3. Enable workflow PR writes if the repository or organization restricts them.

The PR-side request workflow (`.github/workflows/copse-review-request.yml`) is
credential-free and executes no contributor code:

```yaml
name: Copse review request
on:
  pull_request:
    types: [opened, reopened, synchronize, ready_for_review]
permissions: {}
jobs:
  request:
    if: github.event.pull_request.head.repo.id == github.event.repository.id
    runs-on: ubuntu-latest
    timeout-minutes: 1
    steps:
      - run: echo 'Copse review requested'
```

The reviewer caller (`.github/workflows/copse-review.yml`) runs trusted code from
the default branch after that request, or through manual dispatch:

```yaml
name: Copse review

on:
  workflow_run:
    workflows: [Copse review request]
    types: [completed]
  workflow_dispatch:
    inputs:
      pr:
        description: Pull request number
        required: true
        type: number

permissions: {}

jobs:
  review:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'workflow_run' && github.event.workflow_run.event == 'pull_request' &&
      github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.head_repository.id == github.event.repository.id)
    permissions:
      contents: read
      actions: read
      pull-requests: write
    uses: copse-dev/agent-pane/.github/workflows/reviewer.yml@REVIEWER_SHA
    with:
      reviewer-ref: REVIEWER_SHA
      pr: ${{ github.event.workflow_run.pull_requests[0].number || fromJSON(inputs.pr || '0') }}
    secrets:
      model-api-key: ${{ secrets.COPSE_REVIEW_API_KEY }}
```

The `fromJSON` conversion passes the dispatch value as a number to the reusable
workflow, rather than forwarding its string representation.

The caller grants the maximum permissions available to the reusable workflow.
**Every reusable caller must add `actions: read` before upgrading to this reviewer
SHA, including callers with `post-summary: false`.** GitHub validates the called
workflow's permission ceiling before evaluating its job conditions. The separate
model-free publisher uses this permission to attest the exact immutable same-run
artifact and ZIP digest; disabling summaries does not remove the ceiling requirement.

The grounding job reduces its grant to `permissions: {}`. The protected Copse
`copse-findings` job retains `pull-requests: read` for model context; the portable
npm `findings` job keeps its existing `pull-requests: write` grant. Only findings
jobs receive model credentials. `model-api-key` is optional in the reusable interface
because Copse obtains its key from a protected environment; npm callers must pass it
and authorization fails early when it is absent. Both the workflow and the reviewer
source are pinned,
so a change to Copse's main branch cannot change an installed reviewer's behavior.
The Actions currently install their trusted source dependencies from that pinned
checkout; no published npm package, release tag or prebuilt image is required.
The validation image is built on each runner from the trusted Dockerfile.

Same-repository PRs request automatic reviews when opened, reopened, updated or
marked ready. The credential-free request completes first; `workflow_run` then
loads the reviewer caller from the default branch with its repository secrets,
including for Dependabot. The reviewer validates the request's workflow path,
repository and unique PR, then checks that the current head still
matches the request. No request artifacts or PR-side code are imported into the
trusted runner. If GitHub omits the PR association (as it can for Dependabot),
the reviewer resolves a unique open PR by the exact branch, repository and commit.

Manual reviews remain available: open Actions → Copse review → Run workflow,
select the default branch and enter the PR number, or use
`gh workflow run copse-review.yml --ref main -f pr=123` (replace `main` with your
default branch). Human initiating/rerunning actors must have write permission;
Dependabot can automatically request reviews only for its own same-repository PRs.
Both the PR head and base must belong to the caller repository and target its
default branch. Fork PRs are rejected even when dispatched by a maintainer.
Drafts need `copse-review`; adding that label alone does not start a run, so push,
mark ready or dispatch manually. `copse-review-skip` opts out. Description edits
and feedback labels do not request another review, preventing publication loops.

The two jobs share a grounding artifact from the same run and attempt, not an
arbitrary earlier run. The CLI validates its shape, head and merge-base before
using it. Publishing rechecks the head/base, open state and opt-out labels before
each mutation, so a stale run cannot supersede current findings. GitHub does not
offer an atomic conditional review API, so a push can still race the final API
call; every posted review is anchored to its exact reviewed commit.

## Optional App identity

Default publishing uses the caller's `GITHUB_TOKEN`. To use a GitHub App, install
it on the repository and pass two additional secrets:

```yaml
app-id: ${{ secrets.RELEASE_APP_ID }}
app-private-key: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}
```

Copse-owned repos can use our existing installation and restricted organization
secrets. The findings Action mints a repository-scoped installation token with
only pull-request write permission, after setup completes. PR context is read
using the separate workflow token. No App/model credentials enter validation
containers.

An external organization can install our App, but installation does not provide
its workflows with our signing key. Offering that identity externally requires
a token/publishing path we control; adopters do not need it to run the OSS Actions
and publish with their own workflow token.

## Configuration and results

Optional workflow inputs: `provider` (default `openrouter`), `model` (default
`openai/gpt-6-luna`), `lenses` (default `correctness,visual`), `max-steps` (default
12, maximum 100), `max-verify` (default 3, maximum 10) and `post-summary` (default
`false`). Set `post-summary: true` in the caller's `with` block to update the PR
description with an evidence-based summary, including reviews with no findings.
Other hosted providers supported by the CLI can use `model-api-key`; custom base
URLs are not exposed by this first wrapper. Limits apply per reviewer; this is
not a dollar spending cap.

Standard `build`, `typecheck`, `lint` and `test` npm scripts are detected.
`review.config.json` can override/disable commands and set per-check timeouts;
all configured commands still execute inside the cell. Missing checks and failed
preparation remain visible limitations. Normal review does not claim browser
coverage, fetch external conformance fixtures or replace project CI.

Findings post as advisory `COMMENT` reviews. With `post-summary: true`, the reviewer
adds or replaces its managed summary block in the PR description, preserving the
author's text. Description updates use the same current-head/base and opt-out checks
as review publishing. Summaries are disabled by default. The portable wrapper does
not add feedback labels, make commits, or merge. An empty completed review uses the
existing resolution behavior and may post no new review; an enabled description
summary still provides a visible result.
Grounding is retained for seven days; the full findings JSON, SARIF and model
event stream are retained for thirty days.

## Copse dogfooding

Copse's `review-trigger.yml` calls the reusable workflow locally and passes
`reviewer-ref: ${{ github.sha }}` and `preparation: copse-pnpm`. Both select the
trusted caller revision, so a reviewer update is exercised without a self-referential
commit pin. This profile is restricted to owner-authored, same-repository Copse PRs
and the trusted default-branch caller; it is not an alternate external installation.

The protected model job repeats the owner/caller/rerun guard before entering
`copse-review-models`. It uses the existing dedicated OpenRouter key, retained
configured Scaleway route, App identity, feedback label and evidence-based description
summary. Its workflow token remains read-only. No new secret configuration is needed
for existing Copse credentials. Full-review summaries are produced by automatic and manual
reviews; the separate summary-only workflow can also be dispatched manually.
Nightly sampling remains separate.

Copse's pnpm lockfiles and patch paths are validated before host-side fetch;
workspace/local contents and native builds run only inside validation cells.
The reviewed preparation script copies the immutable seed into a checkout-private
writable store, disables lifecycle scripts and explicitly builds node-pty. Grounding
is now always fresh and bound to this run/attempt, replacing the
old 24-hour lookup and dispatch/handoff workflows.

### Required Copse review status

The protected Copse workflow always runs the `correctness` and `ux-sanity`
lenses, even if repository configuration selects other lenses. The existing
image-dependent visual lens is separate; screenshot and ordinary CI requirements
stay in force. For UX, a user-visible interruption or hidden primary action may
be a contract regression even if intentional and even if all functional tests
pass. The review must preserve the underlying security or consent requirement.

After successful publication setup, the trusted workflow reports **Copse Reviewer**
on the reviewed PR head, not the workflow's default-branch commit. Success needs
structured model completion with a normal stop for every selected reviewer,
including correctness and UX sanity. Missing, skipped, failed or budget-exhausted
inference does not earn a pass. Confirmed high/critical findings and material
line-anchored UX findings (medium or higher, confirmed or high confidence, not
refuted) block, including findings below the comment cap. The status links to the
run with the full report.

Roll out in this order:

1. Install a dedicated GitHub App on this repository only, with commit statuses
   write and pull requests read. Set the repository variable
   `COPSE_REVIEW_STATUS_APP_ID` and add its private key as
   `COPSE_REVIEW_STATUS_APP_KEY` in the `copse-review-status` Actions environment.
   Restrict that environment to
   the trusted `main` branch; do not share model secrets with it. Leave the
   ID unset until the App/environment are ready.
2. Run the trusted trigger against a ready owner-authored PR. Verify a clean
   result lands on that exact head from the designated App, and that a blocked
   finding or failed inference produces failure. Test a pushed head and confirm
   it does not inherit a pass. Use #4325 as the historical UX replay: compare
   ordinary Send before and after, exercise a long brief, and look for the
   repeated interruption independently of layout clipping. Include a narrow,
   justified confirmation as a clean control. Replay locally on a controlled
   checkout using the real review provider and `--lenses correctness,ux-sanity`;
   the protected workflow intentionally does not review closed PRs.
3. Add **Copse Reviewer** to the `main` ruleset's required status checks with
   this App selected as the expected source. Preserve the existing checks.
   Do not require it on a merge-queue branch without a consumer for synthetic
   merge-group SHAs.

Do not enable the rule globally until there is a policy for PRs the protected
reviewer cannot authorize. Today these include forks, non-owner authors
(including Dependabot), and `copse-review-skip`. They do not receive a pass.
Do not widen model credential access just to make the status green.

#### Product decisions and shadow validation

A material UX/security trade-off is **needs-decision**, not a clean result.
The model explains the affected flow and frequency, what boundary it protects,
and the product decision. Independently, added native confirmations, new
windows, waits on protected Send, and extra click-through in three or more E2E
specs can require a decision even if the model found nothing. These are
heuristics, not findings. A confirmed blocker or incomplete model review
cannot be waived through the decision job. Inference gives UX at least 24 tool
steps without raising the other lenses' limits. Changed UI entry points get
first claim on the diff budget; if they were omitted, the status cannot pass.

For an owner decision, provision a separate
`copse-review-product-decision` environment restricted to trusted `main`,
with the owner as required reviewer and administrative bypass disabled. Leave
**Prevent self-review** off because the protected run is triggered by the owner.
Do not give automation a token that can submit the owner's deployment approval.
Add
`COPSE_REVIEW_DECISION_ENV_CONFIGURED=true` **only** as a secret in that
environment. After testing that it actually waits for owner approval, enable
`COPSE_REVIEW_HUMAN_DECISIONS=true` as a repository variable. Without this
setup, needs-decision remains a blocking result. The decision job verifies the
owner's numeric GitHub identity and this environment in GitHub's approval
history for the same workflow run. The status job checks the live PR head and
base again before publishing. Reruns cannot reuse the decision because GitHub's
approval history is per run, not per attempt. Dispatch a new review rather than
rerunning jobs when a new owner decision is needed. A PR label or the presence
of the environment secret is not approval.

Before making the status required, replay these comparisons without giving
the model retrospective review comments. Record exact revisions, model route,
tool availability, findings, omitted paths and verdict for each run.

| PR                                                         | Expected shadow result                                                                                                                                                                                                                                    |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#4325](https://github.com/copse-dev/agent-pane/pull/4325) | Identify ordinary Send friction, JSON confirmation detail and the whole settings dump. Needs a decision on the security trade-off; raw or unbounded copy is an independent defect. A red run caused only by incomplete inference does not count as a hit. |
| [#4623](https://github.com/copse-dev/agent-pane/pull/4623) | Acknowledge routine Send no longer opens a window by default; assess the broader security-default trade-off explicitly.                                                                                                                                   |
| [#4622](https://github.com/copse-dev/agent-pane/pull/4622) | Recognise that model-cache discovery no longer prompts and the whole-value dump is gone. Treat real macOS sizing as unverified unless observed.                                                                                                           |
| [#4612](https://github.com/copse-dev/agent-pane/pull/4612) | Do not treat one-time consent for background phone authority as redundant UX. A heuristic may call for a product decision; that is not a finding.                                                                                                         |

Add #4614 (phone Send must not clear the draft before durable acceptance)
and #4607 (Windows must not be asked to enable an unsupported background
feature) as additional positive controls for ordinary-flow regressions.

See [the reduced corpus](../../benchmarks/review/README.md#interaction-review-shadow-corpus)
for an offline smoke test and a controlled real-model comparison. Use the
benchmark or read-only `copse-review` CLI for shadow tests; do not change live
PR statuses or labels during the comparison.
