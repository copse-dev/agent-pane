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

## Run or install

Use a trusted copy of `scripts/studio-pr-poller.mjs`, Node 24, a private
absolute state directory via `COPSE_GEMMA_STATE`, and LM Studio with
`google/gemma-4-31b` available locally. Do not point a launch agent at a
mutable PR checkout. Run once with no arguments to poll, or use
`--replay <number>` for a local diagnostic at a known same-repository
PR. Replays never publish. The Studio service runs as an ordinary per-user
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
and writes a distinct neutral `Copse Studio Gemma (advisory)` check.
It publishes only fixed categories and coverage, not free-text model
output. Do not make this check required. Existing local results do not
retroactively publish; the check first appears on the next eligible head.
Luna, branch protection, required checks and screenshot review are unchanged.
