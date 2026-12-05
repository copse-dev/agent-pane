# Using other agents on the same device (ACP client)

For the exhaustive shipping protocol matrix, including rich content and update
replacement semantics, see [ACP v1 content support](acp-v1-content-support.md).

Copse can drive an external [ACP](https://agentclientprotocol.com/) agent that
runs **locally on the same machine** — or, with opt-in, on the remote host of an
SSH workspace — Gemini CLI, Claude (via an ACP adapter), or anything else that
speaks the Agent Client Protocol over stdio. Copse acts as the **ACP client**:
it spawns the agent, hands it your workspace, and renders its activity in the
normal chat UI. The external agent runs its own model loop (and brings its own
auth), while Copse keeps ownership of the workspace and the approval UX.

> **The agent is a separate program — it is not bundled with Copse.** Copse ships
> only `@agentclientprotocol/sdk` (the client/protocol half). The agent half (the
> thing that wraps Claude/Gemini and speaks ACP) is installed separately, e.g.
> `npm install -g @agentclientprotocol/claude-agent-acp` for Claude. Copse can
> install curated adapters with approval. The Claude adapter bundles the Claude
> Code CLI it runs, so sign in with `claude-agent-acp --cli auth login`; a separate
> `claude` install is unnecessary for Copse. Settings shows the install and
> sign-in commands per agent.

> Status: client role, second slice (issues #264, #605), with client terminals
> (#623) — see [Client terminals](#client-terminals) and [Limitations](#limitations).

## How it works

- Each configured agent appears in the model picker under **ACP agents** as
  `acp:<id>`. Selecting it routes the turn to the external agent instead of the
  built-in loop.
- The agent's `session/update` stream is translated into the same chat chunks
  the built-in agent uses, so text and tool calls render normally.
- Copse backs the agent's client callbacks with its own machinery:
  - **`fs/read_text_file`** → a workspace-scoped read (paths are sandboxed to the
    open folder).
  - **`fs/write_text_file`** → the **diff-approval queue**. The agent's write is
    shown to you as a diff and is **blocked until you approve or reject it**.
  - **`session/request_permission`** → Copse's shell gate when the request
    runs a command (an `execute` request, or one with no kind or `other` that
    carries `rawInput.command`), otherwise the normal approval dialog. See
    [ACP permission requests](shell-permissions.md#acp-permission-requests).
- Your configured **MCP servers** (stdio, plus http when the agent supports it)
  are handed to the agent via `session/new`, so it can mount them itself. The
  same trust and enable gating applies as for Copse's own connections.
- A curated slice of **Copse's own tools** (workspace read/search/edit, Git,
  shell/background commands, read-only worktree preflight, model-tier advice,
  GitHub/CI, staged-diff visibility, archive extraction, video stills, and
  web/browser) is offered as a per-session
  localhost MCP server (the **native-tool bridge**, issue #602). An agent that
  supports http MCP servers mounts it directly; any other agent gets the same
  server as a stdio MCP server, a small relay (`acp-bridge-stdio-relay.ts`)
  that the agent spawns under Copse's own executable and that forwards each
  message to the bridge with its bearer token. Every ACP agent must support
  stdio MCP servers, so registry and custom agents get Copse's tools too. The
  relay only talks to a loopback `http:` URL, and the URL and token travel in
  its environment, never its arguments. A sandboxed agent may read the Copse
  runtime and the relay script for this, nothing more. Calls execute through the same `ToolRegistry` as
  built-in model runs, so the normal path validation, diff queue, permission
  policy, sandbox escape, and approval dialogs apply. Disable with the
  `acpNativeBridgeEnabled` setting. Bridged calls arrive on their own async
  chain, so the bridge rebinds the owning thread's _identity_ (not its
  filesystem root) around each one — that is what lets `read_archive` unpack
  into the right conversation's directory. Results carry images as MCP image
  content, so `video_frames` returns the stills themselves rather than a
  manifest describing pictures the agent never received. Tools that need the
  native loop's transcript or orchestration state (ask_user, explore subagents,
  todos, memories) stay private. `advisor` receives an explicit transcript context,
  and `read_skill` receives an independent bounded activation context for the ACP run. Core and first-party plugin tools remain opt-in
  because a registered tool may depend on native turn state or have effects the
  bridge cannot represent. An inventory test fails when a new tool has no ACP
  exposure decision, so additions cannot be silently forgotten.
- **Offered, listed, kept.** Offering the bridge in `session/new` does not give
  the agent its tools. The agent has them only once it lists them (`tools/list`,
  #4144), and even a listing is not proof. Claude Code accepts the listing,
  then drops every tool of an MCP server if one input schema has no
  `type: "object"` at the top level or has a top-level `anyOf`/`oneOf`/`allOf`
  (#4142). Copse guards each step:
  - **Schemas.** Every tool's model-facing schema goes through
    `modelFacingInputSchema` (`tool-input-schema.ts`), for both the bridge
    (`toMcpTools`) and Copse's own providers (`toLLMTools`).
    `ToolRegistry.register` refuses a first-party tool whose schema fails that
    check, except in a packaged build, so a `z.union` tool fails its first test.
    A union of object shapes advertises a flat envelope from `objectEnvelopeOf`
    as its `rawParameters`, and its zod schema still validates each shape.
    MCP, user-plugin and custom tools carry `untrustedSchema`: they are never
    refused, but the exports leave a bad one out with a warning.
  - **Mounting.** If the agent never lists the tools within a short window
    after its session opens, the thread says once that Copse's tools aren't
    available to it, and the prompt stops steering it to them.
  - **Dropping.** If the agent's own runtime later refuses a listed tool as
    `No such tool available`, the thread says so once. Copse acts only on a
    failed call that the adapter itself named as that Copse tool, and only
    when Claude Code's stated reason says the server lacks the tool. A
    transient reason, such as "still connecting", doesn't count. The next
    prompt tells the agent to ignore earlier steering to Copse's tools, and the
    reason is logged.
  - **Guidance.** The turn's Copse guidance (canonical `turnStart`) is built
    after the mount is known. It names only the bridge tools the agent actually
    has: listed, and not dropped since. Each Copse-managed prompt also names the
    current exact bridge server, including when an existing provider session is
    resumed or loaded in a new process. That current host identification supersedes
    earlier bridge identities in the conversation. The replacement gets its own
    nonce; another `copse`-prefixed server or matching tool names cannot inherit
    native authority or approvals. Agent-managed turns retain native prompting
    without Copse's prompt assembly.
- **How a tool call gets its name differs per agent**, and no agent fills in
  every field. Wire traces of three (captured with the `COPSE_DEBUG_ACP_UPDATES`
  flag from #1659):
  Claude sends the qualified name (`mcp__copse-<nonce>__run_shell`: each
  bridge is mounted under its own `copse-<nonce>` name, #4125) everywhere; Cursor
  titles the call `MCP: tool` with empty arguments and reveals the real name
  **only** on the permission request; Codex sends no title on permission
  requests but does send the arguments. Copse treats the permission request as a
  patch over the display notification, so each agent's missing half is filled
  from whichever channel carries it. A consequence worth knowing: under Cursor,
  a bridged or MCP call that is auto-approved never produces a permission
  request, so it can keep the generic `MCP: tool` label.
- **An abandoned bridged call does not lose its approval.** MCP clients give
  up on a silent tool call after their own timeout (Codex: roughly 300 s), and
  a bridged `run_shell` blocked on "Run outside sandbox?" is silent for as long
  as the user takes to answer. The bridge aborts the call with an
  `AbandonedCallAbort` reason; the approval service (`approval.ts`) treats that
  as a detach rather than a cancel — the prompt stays open, the call fails with
  a clear "approval is still pending, retry the exact same call" error (which
  reaches the agent when it cancelled over MCP; a dropped connection has no one
  to deliver it to), and the user's eventual answer is kept for ten minutes so
  the identical retry (same command, working directory and thread) reuses it
  without prompting again. A retry that arrives while the prompt is still open
  simply joins it. Turn end still dismisses the prompt, as before.
- Copse skips the agent's duplicate approval for **its own** bridged tools only
  on adapter-authored provenance carried by the permission request itself,
  never on a title prefix (#1446, [plan](plans/acp-tool-provenance.md)).
  - **Claude** qualifies through `_meta.claudeCode.toolName`
    (`mcp__copse__gh_pr_view`).
  - **Cursor** qualifies through its exact permission-request title
    (`copse-gh_pr_list: gh_pr_list`). A title is weak evidence, so a request
    the agent marks `execute`, `edit`, `delete` or `move`, or one that carries a
    command line in `rawInput.command`, is never delegated on
    titles alone.
  - **Codex** titles its notifications `mcp.copse.<tool>`, but its permission
    requests carry no title and no `_meta` identity. An earlier report can
    only veto a request's own claim, never stand in for one, so Codex's
    bridged calls still prompt twice. The bridge's own gate still enforces
    them, so this is noise, not a hole.

  Every claim on the request and on the agent's earlier reports of the same
  `toolCallId` must agree, and the tool must be one this session's own bridge
  serves: a local agent whose bridge started, mounted over http or through the
  stdio relay. Titles match only
  the literal observed shapes, so shell text such as `copse=;. ./run_shell`
  claims nothing. Each delegation is recorded as an `acp` `allowed` decision.
  The bridge's `bridge-request` record repeats its `toolCallId` when the call
  can be matched (same tool, and the same arguments when the request carried
  any), so an export can attribute both layers.

- Known agents (the Claude, Gemini, and Cursor catalog entries) are **spawned
  under the workspace seatbelt** on macOS when the project sandbox is active
  (issue #590): writes confined to the workspace, home denied except the agent's
  own config dirs, network limited to its declared endpoints (plus loopback for
  the bridge). The confines come from the `KNOWN_ACP_AGENTS` catalog at spawn
  time — no per-config copy — and the config's optional `sandbox` field overrides
  them (an object for custom confines, `false` to opt out). The agent's shell
  children inherit the same confines, and approval prompts cannot override the
  agent's own shell sandbox. Sandboxed turns steer commands through the bridge's
  `run_shell`: that reuses Copse's native permission decision and can run
  approved external commands outside the agent sandbox. Direct agent-shell
  `git push`/`npm install` still fail inside the sandbox. An agent's own
  per-command escape, such as Claude Code's `dangerouslyDisableSandbox`, cannot
  lift a sandbox around its whole process either; Copse refuses Claude Code's
  with an explanation (see
  [shell permissions](shell-permissions.md#an-agents-own-sandbox-escape)).
- **Client terminals** (issue #623): Copse advertises
  `clientCapabilities.terminal: true`, so a spec-following agent asks Copse to
  run each shell command (`terminal/create`) instead of using its own shell.
  Each command goes through Copse's `run_shell` — see
  [Client terminals](#client-terminals).
- **Sessions persist per thread** (issue #605): follow-up turns reuse the same
  agent process and ACP session, so the agent keeps its own context (no
  transcript replay) and background helpers it spawned keep running between
  turns; their queued updates surface at the start of the next turn. Aborting a
  turn sends `session/cancel` but keeps the session alive; sessions idle for 10
  minutes are torn down.

> **Scope of the write guarantee:** the diff queue only sees writes the agent
> routes through `fs/write_text_file`. Well-behaved adapters (the Claude
> adapters, Gemini CLI) use it for file _edits_ when Copse advertises the
> capability, but every agent keeps its own shell tool — a `sed -i` or
> `echo >` from the agent's shell lands on disk directly, gated only by
> `session/request_permission`, which Copse routes through its shell gate.
> A request that runs a command, whether marked `execute` or sent with no kind
> but a `rawInput.command`, is never remembered: no "Always allow" grant
> answers it, and execute grants stored by earlier versions are ignored. A
> one-shot approval never selects the agent's own `allow_always` either.
> Containment and detection of such writes are tracked in #590 and #591.

## Client terminals

ACP lets an agent delegate shell commands to its client through `terminal/*`
([spec](https://agentclientprotocol.com/protocol/terminals)). Copse backs those
methods with its own shell path (issue #623), so a delegated command is gated and
contained exactly like a native `run_shell` call:

- **One `terminal/create` = one `run_shell` call.** The command re-enters
  `run_shell` through the native bridge's turn binding: the permission gate and
  platform matrix ([shell permissions](shell-permissions.md#acp-client-terminals)),
  the per-command project sandbox (ASRT seatbelt on macOS, bubblewrap on Linux),
  the package firewall, environment scrubbing, worktree change adoption and the
  unsandboxed-retry prompt after a verified sandbox block. Copse runs the command
  in its main process, not inside the agent's spawn-time seatbelt (#590), so an
  approved retry or an external command can actually leave the project sandbox.
- **Command text.** With `args`, the request is treated as an argv and every word
  is shell-quoted; without `args`, `command` is a shell command line. `env`
  entries become `export NAME='value'` lines ahead of the command and `cwd` (the
  workspace root or a directory inside it) becomes a `cd` line, so the approval
  prompt shows, and the classifier judges, everything that will run. A `cwd`
  outside the workspace or an invalid variable name is refused without running.
- **Results.** `terminal/output` returns the raw output (the last
  `outputByteLimit` bytes, which defaults to and is capped at 1 MiB, trimmed at a character boundary) and
  the exit status once the command finishes; `terminal/wait_for_exit` resolves
  with it. After an approved unsandboxed retry the output holds both attempts,
  separated by a `[Copse] Retrying outside the project sandbox (approved).` line,
  and the status is the retry's. A declined retry appends run_shell's decline
  message. A command Copse never ran (a rejected prompt, a refused `cwd`, a call
  with no turn bound) reports exit code 126 with the reason as its output.
- **Lifetime.** Commands share run_shell's 30-minute foreground cap.
  `terminal/kill` stops the process tree and keeps the terminal readable;
  `terminal/release` kills it if still running and invalidates the id. Stopping
  the turn kills its commands, and closing the agent session kills every
  terminal it still holds. One session may hold 16 unreleased terminals.
- **When terminals are offered.** Only together with the native bridge (local
  agents with `acpNativeBridgeEnabled` on), never to an agent on an SSH host and
  never on Windows. Otherwise the capability is `false` and agents keep their own
  shell, as before.

## Configure an agent

### Settings panel (recommended)

Open **Settings → General → Providers** and choose an agent's provider chip.
The device-agent panel scans your device when selected and
shows a **chip row** — one chip per agent — that hides each agent's details until
you pick it, the same pattern as **Settings → Providers**. A dot marks the agents
you've already added.

- **Known agents** include Gemini CLI, Claude, Cursor, Codex and GitHub Copilot CLI.
  Select one to see whether it's installed, the **Install** command to get
  it, the **Sign in** command to authenticate it (e.g. `claude-agent-acp --cli auth login`), and
  an **Add to my agents** button.
- Once added, selecting an agent's chip opens its editor — change its model /
  permission mode, enable/disable it, or **Remove** it.
- The trailing **Add agent** chip is a custom form (id, title, command, args
  one-per-line, `KEY=value` env, enabled) for anything not in the shortlist.

Changes are saved immediately; reopen the model dropdown to see them. **Re-scan
device** refreshes the installed/running status after you install something.

Selecting a curated preset (Claude, Codex or Cursor) runs **auto-setup**:
missing adapters can be installed (with an approval), and an already-installed
adapter that is behind the npm registry latest can be upgraded the same way.
Upgrades use the `npm` beside the resolved binary so an nvm/prefix install stays
in that prefix. Cursor is never auto-installed (its installer is not npm). Manual
entries (Gemini and Copilot) and the custom-agent form only scan the device; they
do not trigger setup or upgrades of unrelated presets.

Auto-setup also runs every time a workspace opens, so a preset whose binary is
already on `PATH` (no missing package to install) is registered and shows up in
the model picker without visiting Settings at all — the approval dialog only
appears when there is a package to install or upgrade.

> Tip: you can **Add** a known agent before installing it — Copse stores the
> config now, and you run the shown Install/Sign in commands when ready.

GitHub Copilot CLI is a **manual** entry, separate from auto-setup presets. Install
it with `npm install -g @github/copilot` (Node.js 22+), then run `copilot login`.
The catalog launches `copilot --acp --stdio`; ACP is in public preview. GitHub-hosted
models use your Copilot plan and usage limits, while BYOK uses the selected
provider's billing and requires a custom sandbox endpoint. See the
[candidate review](acp-catalog-review.md) for evidence, confinement limits and
verification status, including why OpenCode remains deferred. Qwen Code is now in the catalog
(`qwen --acp`, added in [#3745](https://github.com/copse-dev/agent-pane/pull/3745)); the review
records its auth and billing caveats.

To discover agents beyond that reviewed list, choose **Add provider → An agent
installed on this machine → Browse agent registry**. Search the public stable
registry and select **Review configuration** to open a custom-agent draft.
The browser fetches only when requested and can refresh its results. It checks
direct executable names on PATH without running them; package-only entries have
unknown installed status, even when `npx` or `uvx` is installed.

Registry entries are **unverified by Copse**. Review the publisher's installation,
authentication, billing and platform instructions, then fill in the installed
command. Adding a registry draft leaves it disabled. Open the saved agent and
explicitly select **Enabled** to authorize starting that command, including model
detection. No package runner is filled in as an automatic installer, and no
registry environment values, permission modes or sandbox allowances are imported.
Custom agents use the existing custom-agent confinement rules; registry presence
does not establish a sandbox profile. See [registry discovery](acp-registry-discovery.md).

### When a sign-in lapses

External agents hold their own credentials, and those expire. When a turn fails
because the agent could not authenticate, Copse now says so in the agent's own
terms and offers to fix it: the chat message names the command that signs that
agent in again (`claude-agent-acp --cli auth login`, `cursor-agent login`, `codex login`, …), and a
prompt offers to open a shell in the **Shells** pane already running it. Finish
the sign-in there, then re-send your message — Copse cannot complete another
program's login flow for you.

Claude uses `claude-agent-acp --cli auth login` for both first-time sign-in and
expired-session recovery. This runs the adapter's bundled Claude Code CLI and
stores the same account login as the standalone `claude` command. The normal
login flow chooses the account method; `--sso` is optional
when you need to force corporate SSO. `claude setup-token` is for headless or CI
use: it prints a long-lived token without saving a login, so it is not the
desktop sign-in command.

Expiry is worth understanding rather than just re-running: an OAuth login
refreshes its own access token in the background, so a _sandboxed_ agent that
cannot reach its provider's token endpoint will keep working until the current
token ages out and then fail with `OAuth access token has expired`. If that
happens repeatedly, check the **Sandbox network audit** card at the end of the
turn for a blocked host and add its domain to that agent's
`sandbox.allowedDomains` override. The card names the blocked destinations but
points at Copse's bridged GitHub, CI and shell tools first: those reach the
network from the host and need no allowlist entry, so widening the agent's own
egress is for hosts no bridged tool can stand in for — a token endpoint being
exactly that case. The Claude presets allow `anthropic.com`,
`claude.ai`, and `claude.com` (the console moved to `platform.claude.com`, which
is where an OAuth login refreshes) for exactly this reason.

### Detect from the command line

Prefer the terminal? Run the standalone detector, which prints what's installed
plus a ready-to-paste config block:

```sh
npm run detect:acp     # or: node scripts/detect-acp-agents.mts
```

### The underlying setting

Both the panel and the detector write the `registeredAcpAgents` setting. You can
also edit it directly (e.g. from the app DevTools console with
`window.api.settings.set('registeredAcpAgents', [...])`). Each entry matches the
`AcpAgentConfig` shape:

| Field            | Required | Notes                                                              |
| ---------------- | -------- | ------------------------------------------------------------------ |
| `id`             | yes      | Lowercase slug (`a-z`, `0-9`, `-`). The model value is `acp:<id>`. |
| `title`          | yes      | Shown in the model picker.                                         |
| `command`        | yes      | Executable to spawn (absolute path or on `PATH`).                  |
| `args`           | no       | Arguments passed to the command.                                   |
| `env`            | no       | Extra environment variables for the agent process.                 |
| `permissionMode` | no       | ACP **session mode** to start each session in — see below.         |
| `enabled`        | yes      | Only enabled agents appear in the picker.                          |

Example value:

```json
[
  {
    "id": "gemini-cli",
    "title": "Gemini CLI",
    "command": "gemini",
    "args": ["--acp"],
    "env": { "GEMINI_API_KEY": "..." },
    "enabled": true
  }
]
```

Once saved, pick **Gemini CLI** from the model dropdown (under **ACP agents**)
and chat as usual. Open a folder first — the agent needs a workspace to act in.

### Permission mode (relaxing the agent's prompting)

In ACP **client** mode, whether the agent asks for approval is entirely the
_agent's_ own policy — Copse just renders the `session/request_permission`
dialog it sends. ACP exposes that policy as **session modes** (e.g. Claude
Code's `default` / `acceptEdits` / `bypassPermissions` / `plan`). Set
`permissionMode` on the agent config (or pick one in the **Permission mode**
dropdown after **Detect models**) and Copse applies it with `session/set_mode`
right after the session is created — before the first prompt — so the agent's
own prompting is relaxed or tightened for the whole session. The dropdown is
populated from the modes the agent advertises in `session/new`; leave it on
**Agent default** to keep the agent's own behavior. An unknown/stale value
silently degrades to the agent's default rather than failing the turn.

> **Sandboxed Claude presets default to `acceptEdits`.** When a Claude preset
> runs under the workspace seatbelt (issue #590), the seatbelt already contains
> writes to the workspace and scratch dirs and the post-turn audit surfaces
> anything that bypassed the diff queue — so prompt-per-edit adds friction
> without adding safety. Copse therefore defaults those sandboxed sessions to
> `acceptEdits` unless you set `permissionMode` yourself. Unsandboxed agents
> keep their own default prompting. Note that approving a request never lifts
> the seatbelt: a sandboxed agent that asks to touch a genuinely denied path
> (system `/tmp`, network) still fails with `EPERM` even after you approve it.

> **Sandboxed Codex keeps `agent` mode.** Codex orchestrates tool calls from an
> opaque code-mode `exec` cell. Copse automatically accepts that cell only when
> the Codex preset is inside the native project seatbelt; concrete shell commands
> still include their command text and pass through Copse's ordinary shell gate.
> This avoids a prompt before every Copse MCP call without selecting Codex's
> broader `agent-full-access` mode for normal product sessions.

### Reasoning level and the agent's other selectors (experimental)

Beyond the model, ACP lets an agent advertise arbitrary **session config
options** on `session/new` — each a labelled list of values with an optional
`category`. The spec reserves `model`, `model_config`, `mode`, and
`thought_level` (reasoning/thinking effort), and is explicit that the category
is a UX hint: _"It MUST NOT be required for correctness. Clients MUST handle
missing or unknown categories gracefully."_

Copse therefore surfaces **every** `select` option the agent advertises, whatever
its category, in the composer's model picker:

- Open the picker and the agent's selectors are listed under the models —
  `Thinking effort · Medium`, `Mode · Default` — each drilling into its choices.
- **Right-click the model picker** for the same choices on one flat menu,
  without opening the model list.
- An option Copse has no label for still appears, using the agent's own `name`.

Choices are stored per agent: config options under their `configId` in
`configOptions`, and a session mode in `permissionMode` (see above). Values are
validated against what the agent advertises before anything is sent — a level
that disappears with a model switch is logged and skipped, not forced.

Reasoning level applies with `session/set_config_option` and switches **live**:
picking a new one takes effect on the next turn of the same session, with no
respawn and no lost context (the same treatment as the model). A session **mode**
still needs a fresh session, so it is part of the pool fingerprint.

The list comes from **Detect models** in Settings, which caches what the agent
advertised. An agent that has never been probed shows no selectors.

> Agents differ in what they expose. In ACP v1 many surface permission modes via
> `modes`/`session/set_mode` rather than as a `mode` config option, and some
> encode reasoning effort as separate _models_ instead of a `thought_level`
> option — in which case it stays in the model list where it already was.

### A note on secrets

The spawned agent runs its own model loop, so Copse **scrubs its own cloud LLM
provider keys** (Anthropic/OpenAI/OpenRouter/…) from the agent's environment.
The agent must bring its own credentials: pass them explicitly through `env`
(as in the example above), or rely on the agent's own login/config. Non-LLM tool
tokens such as `GITHUB_TOKEN` are passed through.

### The agent's own config/home directory

An agent `resolveAcpConfigDirEnvVar` (`acp-agent-registry.ts`) recognises as
wrapping Claude (today, any Claude ACP adapter — see `isClaudeAcpAgent`) is
**thread-scoped by default** when it runs locally: Copse points
`CLAUDE_CONFIG_DIR` at
`<chat store>/<projectId>/<threadId>/acp-agent-config/<agentId>/`
(`acp-agent-config-dir.ts`) rather than letting the agent fall back to the real
`$HOME`. Without this, every ACP-backed Copse thread shares — and is shaped
by — whatever the signed-in device's Claude Code account has globally:
personal synced skills, plugins, and MCP servers from a completely unrelated
context, with no relation to the project the thread is actually working in.

**The login is not scoped.** `CLAUDE_CONFIG_DIR` alone would sign every new
thread out: Claude Code derives its secure storage from that directory too. On
macOS the Keychain item becomes `Claude Code-credentials-<first 8 hex of
sha256(dir)>`, and on Linux/Windows `.credentials.json` moves into the
directory. Copse's Settings auth check stays unscoped, so it would still say
"signed in" while the agent failed. Copse therefore also sets an **empty**
`CLAUDE_SECURESTORAGE_CONFIG_DIR`, which the CLI reads as "the default
Keychain item and `~/.claude/.credentials.json`". Every thread uses the account's
one real login, its token refreshes and their lock included, and nothing
credential-shaped is linked or copied into the thread.

Scoping happens only when Copse can see that the CLI the adapter will run
honours that variable. That means **Claude Code 2.1.144 or newer**, read from the
`claudeCodeVersion` of the `@anthropic-ai/claude-agent-sdk` installed with the
adapter (`@agentclientprotocol/claude-agent-acp` 0.37.0+). Copse finds the
adapter on the agent's own spawn `PATH`, so a `PATH` set in Settings is
respected. An older adapter
already hashes the Keychain item name but ignores the override, so it is left
**unscoped** rather than signed out. So is any agent whose CLI Copse cannot
identify:

- a runner such as `npx`;
- a `CLAUDE_CODE_EXECUTABLE` override;
- an install with no SDK version to read.

Run `npm install -g @agentclientprotocol/claude-agent-acp@latest` to get the
scoping on an older install.

**SSH-hosted agents are never scoped.** The directory is a path on this
machine, so it means nothing on the remote host. Putting it in the agent's
`env` would also make the forwarding consent prompt (`acp-remote-env-gate.ts`,
see [`acp-over-ssh.md`](plans/acp-over-ssh.md)) ask to send it there. A remote agent
keeps the host's own `~/.claude`. Copse asks to forward only the env configured
in Settings.

An explicit `CLAUDE_CONFIG_DIR` in the agent's own `env` (Settings → Coding
agents) always overrides the default, for example to point every thread at one
shared config on purpose. Copse then adds no secure-storage override, so that
directory behaves exactly as it does for the CLI on its own, login included.

A sandboxed agent may read and write its scoped directory (`.claude.json`,
session transcripts under `projects/`). The rest of the chat store stays
read-only to it, and a directory the agent's own `env` names is never granted,
because it can be any path.

This directory is a root-level sibling of `events.jsonl`, like the ACP wire
trace: untouched by thread save/load, and carried along by "Export thread
folder (ZIP)".

## Tool parity with native Copse

ACP client mode and the **built-in Copse agent loop** (cloud/local models such as
Fable or Sonnet) do **not** expose the same tool surface today:

| Capability                       | Built-in Copse (native model)                                                               | ACP client (`acp:<id>`)                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Read/search files                | `read_file`, `search_codebase`, `search_code`, … (default) or `explore` subagent (optional) | External agent tools, plus equivalent bridged Copse tools                            |
| Edit files                       | `write_file` / `str_replace` → diff approval when needed                                    | `fs/write_text_file` or bridged edit tools → same queue                              |
| Shell / CLI                      | `run_shell` (structured; prefer dedicated tools for reads)                                  | Client terminals and bridged `run_shell` / `run_background`; private shell sandboxed |
| Git / GitHub                     | `git_*`, `gh_*`, CI tools                                                                   | Equivalent bridged Copse tools                                                       |
| MCP servers                      | Copse `ToolRegistry` (`mcp__*` tools)                                                       | Forwarded via `session/new` (agent mounts them itself)                               |
| Shared context-free native tools | Copse `ToolRegistry`                                                                        | Native-tool bridge (localhost MCP, approval-gated)                                   |
| Skills, todo/plan tools          | Copse `ToolRegistry`                                                                        | **Not forwarded**                                                                    |

**Default native behavior** (Settings → Local models → _Route reads and searches
through exploration subagents_ **off**) exposes direct read/search tools so native
models behave similarly to typical ACP coding agents instead of hiding those tools
behind `explore` or falling back to `run_shell` (`grep`, `cat`, …).

**`copse --acp`** (server mode) is the opposite direction: Copse exposes its full
native loop to an external ACP _client_.

## Limitations

This first slice intentionally leaves the following for follow-ups (issue #264):

- **Terminals are opt-in for the agent.** Copse advertises `terminal: true`, but
  an adapter may still run commands with its own shell (inside the spawn-time
  seatbelt, where approval cannot override the sandbox). Copse does not
  prompt-steer adapters toward terminals. An agent that asks
  `session/request_permission` for an `execute` call before delegating it can
  still show two questions for an external command: its own, then Copse's gate.
- **No live terminal embed yet.** A tool card that references a client terminal
  (`ToolCallContent` of type `terminal`) still shows the terminal reference, not
  its streaming output; the agent's own `tool_call_update` carries the result.
  Terminals run piped, not in a PTY, so TTY-only tools behave as they do under
  `run_shell`.
- **Sessions are per-thread and idle-bounded.** The agent process and its ACP
  session persist across turns in a thread (issue #605), so the agent keeps its
  own memory and background helpers survive between turns. A session idle for
  10 minutes is reaped to free the process; agents that advertise
  `session/resume` (Claude, Codex) restore the same session on the next turn
  without a transcript replay (issue #830). Agents without resume (or a failed
  resume), and config changes that force a new session, still get a one-shot
  history preamble.
- **Text only on input.** Image attachments are dropped before the prompt is
  sent (the agent receives the text blocks).
- **Todo/plan tools remain private.** Copse-managed local executors that
  mounted the bridge (over http or the stdio relay) receive Copse's filtered skill catalog and
  `read_skill` through the authenticated bridge. Each run has a fresh activation
  allowance (four model-selected skills, 128 KiB of instructions/supporting text),
  shared across transport retries and automatic checkout continuations. A fresh
  replacement session receives the already-charged instruction blocks it lost,
  filtered against current skill availability; that replay never resets the budget.
  Skill preflight uses the negotiated bridge tool list and the external executor
  fact; explicit instructions are resolved after negotiation. Satisfying these
  requirements still leaves workflow/model compatibility untested. Explicit skill
  instructions spend the same byte budget. Plugin enablement, trust framing, cancellation and skill-root containment
  still apply; model selection adds no filesystem or shell grants. When the bridge
  is disabled, unavailable, remote, or the executor never mounted it,
  invoked skills' SKILL.md instructions are still inlined with a notice that their
  supporting files and model-selected skills are unavailable; no catalog is sent.
  Agent-managed runs omit the automatic Copse catalog.
- **Sandboxing is macOS-only and catalog-scoped.** Known presets (Claude,
  Gemini, Codex, Cursor) ship a catalog `sandbox` entry; custom agents spawn
  unsandboxed unless you add `sandbox` (`allowedDomains`, `homeDirs`) to their
  `registeredAcpAgents` entry, or set `sandbox: false` to opt a catalog agent
  out (#590). A sandboxed agent reads its workspace, its declared `homeDirs`,
  the thread-scoped config directory Copse creates for it (read and write), the
  toolchains and git config contained commands get, and, when its preset sets
  `allowMacOsKeychain` (the Claude presets, which keep their macOS login
  there), `~/Library/Keychains`. It can also read its own executable, as the
  wrapper shell finds it on `PATH`, and, when that is a symlink, the file it
  points to, one hop only, file by file and read-only: Cursor's installer puts
  `cursor-agent` in `~/.local/bin`, and without that grant the agent could not
  even start. Only regular files are granted, never a directory. A target the
  agent can already read, such as Cursor's install tree in its home dirs, is
  not granted again. Nothing is granted for a command found in the workspace,
  its home dirs or its scratch paths: it is readable there already, and a
  symlink the repository or the agent can write never chooses a grant. The
  rest of the bin directory stays unreadable and unwritable. It never gets the
  rest of the home directory: no `~/.ssh`, cloud credentials or other projects.
- **A sandboxed Claude agent can read its Keychain login but not renew it.**
  The Keychain grant is read-only, and `security` writes the login keychain
  through a temporary file in that directory, so saving a renewed token fails
  with `EPERM` (exit 161). When the stored access token has expired, Claude
  renews it, can't save it, and keeps using the expired one. On a machine whose
  managed settings set `forceLoginOrgUUID`, the start-up organization check then
  fails with "Unable to verify organization for the current authentication
  token" and the agent exits with code 1 (#4147). Claude prints the same
  message when the check's single, unretried request to Anthropic fails on the
  network, so Copse reports it as a sign-in Claude couldn't verify: usually
  expired (with the Keychain cause only for a sandboxed agent on macOS), or a
  network failure worth one retry. It offers `claude-agent-acp --cli auth login`, since signing
  in from a terminal saves a fresh token, and the note it leaves for the next
  turn does not claim a re-run must fail.

  Claude Code 2.1.33x no longer renews and keeps the expired token: before it
  spends the refresh token it proves the Keychain takes a write, and when the
  sandbox refuses it, the turn fails mid-run with `-32603` "Failed to refresh
  OAuth token: can't save to the Keychain…" (`apiError:
  oauth_refresh_store_refused`, `errorKind: invalid_request`). Its plaintext
  fallback cannot help, since switching to it means deleting the Keychain item.
  The refresh token is never sent, so the sign-in stays valid, but every turn
  fails until something outside the sandbox renews the token. Copse reports
  this as its own failure (`store_refused`): it says the sign-in is still
  valid, offers `claude-agent-acp --cli auth login` from a terminal, notes that
  using Claude outside Copse renews the token too (the agent re-reads the
  Keychain within 30 seconds), and that a `claude setup-token` token set as
  `CLAUDE_CODE_OAUTH_TOKEN` for the agent stops it recurring. Outside Copse's
  sandbox the same message usually means a locked Keychain, so there it
  suggests `security unlock-keychain` first.

  **Copse renews the token outside the sandbox** so these turns don't die
  (`claude-login-renewal.ts`). It never exchanges the refresh token itself
  (#3215): it runs the agent's own bundled CLI once, unsandboxed, as
  `claude-agent-acp --cli -p "Reply with OK." --model haiku --tools ""
  --strict-mcp-config --setting-sources "" --no-session-persistence`, with none
  of the agent's own adapter args, in an empty directory with a throwaway
  `CLAUDE_CONFIG_DIR` and an empty `CLAUDE_SECURESTORAGE_CONFIG_DIR`. Both
  directories sit under Copse's profile (`user-data/claude-login-renewal/`),
  not the temp dir the sandbox can write, with `GIT_CEILING_DIRECTORIES` at
  their parent, and the run's env drops every name listed below. That keeps the default login, its lock and
  its Keychain item while loading none of the user's settings, hooks, tools or
  MCP servers. Claude renews the expired token before the request, under its
  own lock, and saves it to the Keychain, where the sandboxed agent reads it.
  The cost is one Haiku reply (about $0.001 at list price). `--bare` is not
  usable because it skips Keychain reads. It runs at two points:

  - **Before a sandboxed Claude turn**, when the Keychain token is inside
    Claude's own five-minute renewal window. Outside that window Claude would
    not renew, and the check costs one `security find-generic-password` read.
  - **After a turn fails with `store_refused`**, since a token can expire
    mid-turn. When that renewal succeeds, the thread shows "Claude's sign-in
    was renewed" and asks the user to re-send, with no sign-in offer.

  It applies only on macOS, to a local sandboxed agent with the Keychain grant
  when neither its env nor Copse's own sets a credential, config dir or CLI
  (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_EXECUTABLE`), and only to the
  `@agentclientprotocol/claude-agent-acp` adapter, which forwards `--cli`. It
  never runs an adapter whose binary or package sits where the sandboxed agent
  can write (its workspace, project root, state and thread dirs, home dirs or
  temp dirs), since running a file the agent could replace outside the sandbox
  would be an escape.

- **`gh` does not run in a sandboxed agent's own shell.** `~/.config/gh` holds
  the user's GitHub token, so it stays unreadable, and `gh` fails on its config
  before it reaches the network (`failed to read configuration: open
  <home>/.config/gh/config.yml: operation not permitted`, where `gh` prints the
  absolute home directory in place of `<home>`). Copse cannot add to the agent's
  own shell output, so the sandbox note on a fresh session quotes that error,
  placeholder included, and gives the route that session actually has
  (issue #4145). The route follows the bridge tools the agent has listed, not the
  ones Copse offered (#4144), and tools its runtime has since dropped (#4142)
  don't count. If it listed GitHub tools, the note names them, with
  `run_shell` for the rest. If it listed only `run_shell`, the note points there,
  since `run_shell` can ask to run `gh` outside the sandbox. If it listed no Copse
  tools, because no bridge was offered or the agent never connected to the one
  that was, the note says the session has no signed-in route to GitHub and tells
  the agent to tell the user instead of retrying. An unattended container run
  gets that same answer whatever it listed: the guest offers no GitHub tools,
  and its `run_shell` has no network and refuses every approval prompt. Serving `gh` reads to the agent
  process through the host (#3873's per-thread `GH_CONFIG_DIR` and socket) waits
  on that draft.
- **The agent's own GitHub MCP servers are sandboxed too.** A server from the
  agent's own config, such as Claude Code's `plugin:github-connector:github`,
  runs as a child of the agent, inside the same sandbox (#4148). A stdio server
  that reads gh's login dies on the `~/.config/gh` denial before it answers, and
  Claude Code reports `CONNECTION_CLOSED: Connection closed`. A hosted one, such
  as `api.githubcopilot.com/mcp/`, is refused by the network allowlist. Claude
  Code then records the server by name in the thread's
  `acp-agent-config/claude-acp/mcp-needs-auth-cache.json` and skips it for 15
  minutes. Copse leaves that entry alone: the server would fail the same way on
  the next start, so clearing it buys nothing. Instead the sandbox note says
  that if such a server fails to connect, the sandbox is the cause, and points at
  the same GitHub route as above (or, with no route, tells the agent to say so), and
  the post-turn network audit counts `api.githubcopilot.com` as GitHub, so it names
  the bridged GitHub tools. Reproduced on Linux with `srt` and Claude Code 2.1.332
  through a `--plugin-dir` plugin named `github-connector`: the stdio server
  connects outside the sandbox and fails with `CONNECTION_CLOSED` inside it.
- **SSH workspaces are opt-in.** Off by default, ACP agents stay hidden from the
  chat model picker and are rejected at session open on an SSH remote. Turn on
  **Settings → Experimental → ACP agents → Run ACP agents over SSH** to spawn the
  agent on the **remote host** (stdio over the existing ControlMaster connection)
  instead of blocking ACP. The agent binary must be installed and authenticated
  on that host; Copse does not forward local credentials. See
  [`docs/plans/acp-over-ssh.md`](plans/acp-over-ssh.md).

## Comparing agents (capability probe)

Not sure what a given agent actually supports? `npm run probe:acp` spawns each
installed agent, runs the `initialize` / `session/new` handshake (no prompt, no
tokens), and writes a support matrix comparing session resume, prompt content
types, MCP transports, modes, models, auth, and any `_meta` each adapter
tunnels. For write routing / permission payloads / mid-turn `_meta` under a real
turn, use `npm run probe:acp:behavior` (issue #832; spends tokens). See
[`docs/acp-capability-probe.md`](acp-capability-probe.md).

## Capturing the raw ACP wire (`COPSE_DEBUG_ACP_UPDATES`)

When an agent's tool calls show up with a useless label — the reported case is
Cursor rendering every MCP call as `MCP: tool` — the probes above only tell you
what survived parsing. To see what the adapter actually sent, run Copse with:

```sh
COPSE_DEBUG_ACP_UPDATES=1 npm start
```

Every inbound JSON-RPC message from the agent is then appended verbatim to
`acp-debug.jsonl` inside that thread's own folder, beside `events.jsonl`. The tap
sits on the transport, so each line is what the agent said **before** the ACP
schema drops unmodelled fields and before Copse normalizes the rest — an
experimental `name`, a vendor extension key, `_meta`, `rawInput` / `rawOutput`,
`content`, and `locations` all arrive intact. One JSON object per line:

```jsonc
{
  "v": 1,
  "ts": "…",
  "dir": "in",
  "type": "notification",
  "method": "session/update",
  "msg": {/* verbatim */},
}
```

Reproduce a case by starting a thread with the agent, asking it to call one MCP
tool, and letting the call finish. To get the file out, use **Export thread
folder (ZIP)** on the thread — `acp-debug.jsonl` is included — or read it
directly at `~/.copse/workspace/<projectId>/<threadId>/acp-debug.jsonl` (under
`$COPSE_WORKSPACE_DIR` instead, if you set one).

> **The trace is deliberately unredacted.** It contains your prompts, tool
> arguments and output, source code, absolute paths, and any secret an agent put
> in one of those — for example an MCP server token echoed back in `rawInput`.
> Read the file before sharing it, prefer a scratch project when reproducing,
> and never set the flag by default. With the flag unset, no diagnostic file is
> created and nothing is serialized or written.

The one exception to "unredacted" is the header line, which records how Copse
spawned the agent rather than anything the agent sent. Argument values that look
like credentials are masked there — `CLAUDE_CODE_OAUTH_TOKEN=<redacted>` keeps
the variable name so you can still see which credential was passed. This matters
because some agents take their token as an argv entry, which would otherwise put
a live secret on line 1 of a file whose purpose is to be handed to someone else.
Every ACP payload below the header is still written verbatim.

## See also

- [`docs/acp-capability-probe.md`](acp-capability-probe.md) — the Tier-1
  capability probe, Tier-2 behavioural probe, and support matrices
  (`npm run probe:acp` / `npm run probe:acp:behavior`).
- [`docs/plans/acp-client-support.md`](plans/acp-client-support.md) — the design
  notes and phased rollout.
- [`docs/plans/acp-over-ssh.md`](plans/acp-over-ssh.md) — opt-in ACP agents on
  SSH workspaces (Phase 1: remote spawn over ControlMaster stdio).
- [Agent Client Protocol](https://agentclientprotocol.com/) — the protocol spec
  and list of supported agents.

The Usage panel’s Claude sign-in action opens a local console because plan usage reads local credentials, even while an SSH workspace is active. Agent reauthentication still opens the sign-in command on the agent’s host.
