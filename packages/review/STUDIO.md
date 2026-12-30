# Optional post-PR Gemma advisory on macOS

The Studio polls GitHub over outbound HTTPS and submits bounded diff text to
LM Studio at `127.0.0.1:1234`. It does not receive webhooks, run a GitHub
Actions runner, check out candidate files, execute their code, download
screenshots or attach tools to the model.

The pilot is scoped to ready, same-repository Copse PRs targeting `main`. It
starts with new activity, not the whole open backlog. Each pass processes one
candidate; new revisions supersede older revisions. It reads a GitHub comparison
at exact base/head SHAs, then rechecks both identities after gathering input
and after inference. Missing or capped files are reported as partial input.
A timeout, unavailable model or empty result is not an approval.

Selection reserves changed interaction and approval code before docs and tests.
Large files supply excerpts around review or dispatch call sites. The receipt
records files selected and excerpted. A separate source check flags a newly
awaited review on the non-scheduled human path if cancellation stops dispatch;
this is an evidence signal to verify, not a blocking verdict. Gemma reviews
the same bounded code for broader issues, independently of that signal.

## Run or install

Use a trusted copy of `scripts/studio-pr-poller.mjs`, Node 24, a private
absolute state directory via `COPSE_GEMMA_STATE`, and LM Studio with
`google/gemma-4-31b` available locally. Do not point a launch agent at a
mutable PR checkout. Run once with no arguments to poll, or use
`--replay <number>` for a local diagnostic at a known same-repository
PR (including a same-repository stacked base). Replays never publish. The Studio service runs as an ordinary per-user
LaunchAgent, every three minutes while signed in. For another installation,
set the LaunchAgent's ProgramArguments to absolute Node and trusted script
paths, set the environment variable to the private state location, and
set `StartInterval` to 180. Do not install a system daemon or open a port.
Run `node --test scripts/studio-pr-poller.test.mjs` for focused tests.
Remove the service with `launchctl bootout "gui/$(id -u)/dev.copse.studio-gemma"`
if installed with that label.

## Optional GitHub Checks publication

Without credentials, output is local only. To enable publication, install
a **separate** GitHub App on just `copse-dev/agent-pane`, with repository
Checks read/write and no other optional permissions; do not reuse the
required Copse reviewer App or your GitHub CLI token. In the private state
directory, create a mode-0600 `publisher.json` with numeric `appId` and
`installationId` and a mode-0600 `publisher.pem` with the App key. Never
commit either. The poller requests a short-lived, repository-scoped token
and writes a distinct neutral `Copse Mac Review (advisory)` check.
It publishes only fixed categories, coverage and checked source-signals,
not free-text model output. Do not make this check required. Existing local results do not
retroactively publish; the check first appears on the next eligible head.
Luna, branch protection, required checks and screenshot review are unchanged.

### Optional inline comments

The default remains Checks only. After the repository owner enables **Pull
requests: Read and write** for the same repository-scoped GitHub App and accepts
the updated permission, set `"commentsEnabled": true` in the private
`publisher.json`. The worker requests a separate short-lived token limited to
that one repository and permission. It leaves Checks unchanged if comments
cannot run.

Only a fully covered, completed review can comment. The initial rule rechecks a
non-scheduled human Send review and cancellation directly in the complete
GitHub comparison, then anchors a fixed advisory message to its added line on
the current head. It does not post Gemma's free text. It makes at most two
comments per run and one thread per rule and file for that PR, even across
pushes; if it cannot confirm comment history, it does not post. It never
requests changes or marks a review approved. Drafts, forks, and manual replays
cannot post.
