import type { SettingField } from './fields.ts'

import {
  SHARE_TERMINAL_HISTORY_ENABLED_SETTING,
  SHARE_TERMINAL_HISTORY_ENABLED_DEFAULT,
} from '@shared/terminal/terminal-history.ts'

import { AUTO_APPROVAL_LEVELS, AUTO_APPROVAL_LEVEL_LABELS } from '@shared/auto-approval.ts'
import {
  SANDBOX_READ_APPROVED_FOLDERS_DEFAULT,
  SANDBOX_READ_APPROVED_FOLDERS_SETTING,
  SANDBOX_READ_CACHES_DEFAULT,
  SANDBOX_READ_CACHES_SETTING,
  SANDBOX_READ_FIXED_DENIALS,
  SANDBOX_READ_TOOLCHAINS_DEFAULT,
  SANDBOX_READ_TOOLCHAINS_SETTING,
  SANDBOX_READ_WORKSPACE_ONLY_DEFAULT,
  SANDBOX_READ_WORKSPACE_ONLY_SETTING,
} from '@shared/sandbox-read-access.ts'
export const permissionsMarkup = `
          <section class="settings-section" data-section="permissions">
            <h3>Permissions</h3>
            <p class="settings-section-desc">
              What the agent is allowed to do without stopping to ask you.
            </p>

            <fieldset id="tool-permissions-fieldset">
              <legend>Tool permissions</legend>
              <p class="settings-fieldset-desc">
                Choose whether each Copse or MCP tool runs automatically, asks every time, or is
                blocked. These choices apply to future calls; they do not interrupt completed work.
              </p>
              <div id="tool-permissions-host"></div>
            </fieldset>

            <fieldset>
              <legend>Shell commands</legend>
              <div class="environment-setup-settings-row">
                <button type="button" class="ui-btn ui-btn-secondary" id="environment-setup-review">
                  Review suggestions
                </button>
                <span class="field-hint">
                  Suggests changes to these settings from prompts you keep approving in this
                  project. Nothing changes until you choose.
                </span>
              </div>
              <label class="checkbox-label">
                <input type="checkbox" name="autoRunSandboxCommands" />
                Run commands without asking when they stay inside the project folder
              </label>
              <label>
                Also run recognised low-risk commands without asking
                <select name="shellAutoApprovalLevel">
                  ${AUTO_APPROVAL_LEVELS.map(
                    (level) =>
                      `<option value="${level}">${AUTO_APPROVAL_LEVEL_LABELS[level]}</option>`,
                  ).join('')}
                </select>
                <span class="field-hint">
                  Only exact command shapes, never a model's judgement. Reads include
                  <code>git fetch</code> and <code>gh pr view</code> against a remote the project
                  already has; a URL never counts. Higher levels add local commits, then
                  <code>git push</code> and <code>gh pr create</code>. Force pushes, branch
                  deletes, installs, <code>npx</code>, project scripts and anything with
                  <code>$(…)</code> always ask. It applies only in a trusted project with the
                  setting above on, and only while the project sandbox is running. Without a
                  sandbox, on Windows, or if it failed to start, every shape asks. At the write levels,
                  <code>git commit</code>, <code>checkout</code> and <code>push</code> run the
                  project's git hooks inside the project sandbox.
                </span>
              </label>
              <label class="checkbox-label">
                <input type="checkbox" name="safetyClassifierEnabled" />
                Check commands for danger before running them
              </label>
              <label>
                Block outright above this confidence
                <span class="slider-row">
                  <input
                    type="range"
                    name="safetyExternalDenyThreshold"
                    min="0"
                    max="1"
                    step="0.05"
                  />
                  <output class="slider-value" for="safetyExternalDenyThreshold">1.00</output>
                </span>
                <span class="field-hint">
                  Refuse, with no prompt, any command judged this likely to be both dangerous and
                  aimed outside the project. Leave at 1.00 to always ask instead.
                </span>
              </label>
              <label>
                Trusted commands
                <textarea
                  class="settings-code-input"
                  name="trustedShellCommands"
                  rows="5"
                  spellcheck="false"
                  placeholder="xcodebuild"
                ></textarea>
                <span class="field-hint">
                  One command name per line, for tools that are safe but cannot run inside the
                  project folder (for example <code>xcodebuild</code>). These run with no prompt.
                  A line that also does something destructive or reaches the network still asks.
                  Only applies in a project you trust and while the first option above is on.
                </span>
              </label>
              <label>
                Trusted SSH hosts
                <textarea
                  name="trustedSshHosts"
                  rows="3"
                  spellcheck="false"
                  placeholder="build-box.local"
                ></textarea>
                <span class="field-hint">
                  One host name or <code>~/.ssh/config</code> alias per line. In Guarded YOLO,
                  <code>ssh</code>, <code>scp</code>, and <code>rsync</code> to these hosts run
                  without asking; any other host asks first. A destructive remote command still
                  asks.
                </span>
              </label>
              <label>
                Trusted package registries
                <textarea
                  class="settings-code-input"
                  name="trustedPackageRegistries"
                  rows="3"
                  spellcheck="false"
                  placeholder="https://npm.example.com"
                ></textarea>
                <span class="field-hint">
                  One registry URL per line. In Guarded YOLO, an install pointed at one of these
                  with <code>--registry</code>, <code>--index-url</code> or a variable such as
                  <code>GOPROXY</code> runs without asking; any other registry asks first.
                  Turning off checksum or TLS checks (<code>--trusted-host</code>,
                  <code>GOSUMDB=off</code>) still asks.
                </span>
              </label>
              <label>
                Production targets
                <textarea
                  class="settings-code-input"
                  name="productionTargets"
                  rows="3"
                  spellcheck="false"
                  placeholder="prod-eu-cluster"
                ></textarea>
                <span class="field-hint">
                  Cluster contexts or namespaces, cloud projects or profiles, and database or SSH
                  hosts that count as production, one per line. In Guarded YOLO, any
                  <code>kubectl</code>, cloud, <code>ssh</code> or database command that names one
                  asks first, reads included. Matches whole names only.
                </span>
              </label>
            </fieldset>

            <fieldset id="sandbox-read-access-fieldset">
              <legend>Sandbox read access</legend>
              <p class="settings-fieldset-desc">
                Folders outside the project that sandboxed commands can read without asking.
                They can never write to them, and they still have no network.
              </p>
              <label class="checkbox-label">
                <input type="checkbox" name="${SANDBOX_READ_TOOLCHAINS_SETTING}" data-sandbox-read-group />
                Toolchains and SDKs
              </label>
              <p class="field-hint">
                Xcode and its Command Line Tools, Homebrew, and the Node, Rust, Python and Ruby
                versions installed by nvm, fnm, Volta, asdf, mise, rustup, pyenv, uv and rbenv.
              </p>
              <label class="checkbox-label">
                <input type="checkbox" name="${SANDBOX_READ_CACHES_SETTING}" data-sandbox-read-group />
                Package caches and build logs
              </label>
              <p class="field-hint">
                Downloaded packages and logs from npm, pnpm, Yarn, pip, uv, Cargo, Go, Gradle, Maven
                and CocoaPods.
              </p>
              <label class="checkbox-label">
                <input
                  type="checkbox"
                  name="${SANDBOX_READ_APPROVED_FOLDERS_SETTING}"
                  data-sandbox-read-group
                />
                Folders you approved for a project
              </label>
              <p class="field-hint">
                When the agent asks to read a folder such as a sibling checkout, you can tick the box
                to keep it readable in every chat in that project. Off: approvals last for one chat.
              </p>
              <div id="sandbox-read-folders-host" class="sandbox-read-folders"></div>
              <label class="checkbox-label">
                <input type="checkbox" name="${SANDBOX_READ_WORKSPACE_ONLY_SETTING}" />
                Workspace only
              </label>
              <p class="field-hint">
                Turns off every group above, so a command that reads outside the project asks
                first, except where a chat already approved that read for itself. System folders
                such as <code>/usr</code> stay readable, as before.
              </p>
              <div class="sandbox-read-fixed">
                <span class="field-hint">Always unreadable to sandboxed commands, whatever these settings say:</span>
                <ul class="sandbox-read-fixed-list">
                  ${SANDBOX_READ_FIXED_DENIALS.map((denial) => `<li>${denial}</li>`).join('')}
                </ul>
              </div>
            </fieldset>

            <fieldset>
              <legend>Guarded YOLO</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="guardedYoloContainFirst" />
                Keep commands in the project sandbox until you approve leaving
              </label>
              <p class="field-hint">
                Off by default. Guarded YOLO runs any command its safety check passes, including
                ones that go outside the project folder or onto the network, without asking. Turn
                this on to run those inside the project sandbox first: a command the check wrongly
                passed cannot reach the rest of your computer or the network unless you say so.
                The cost is more prompts. When the sandbox blocks a command, Copse asks you before
                running it outside, even for commands the low-risk setting above would allow, so
                work that genuinely needs the network or other folders asks each time. Without the
                project sandbox (on Windows, or if it fails to start), those commands ask before
                they run instead. Commands on your trusted list still run outside without asking,
                and coding agents you add from outside Copse run their own commands, so this does
                not change them.
              </p>
            </fieldset>

            <fieldset>
              <legend>File edits</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="acpAutoApproveEditsWithBackup" />
                Let agents on this machine edit files without asking (a backup is taken first)
              </label>
              <p class="field-hint">
                Copse snapshots your uncommitted work before the agent starts, so if an edit
                overwrites something the Changes panel offers a one-click
                <strong>Restore pre-session changes</strong>. Shell commands and web requests still
                ask. Turn off to review every file edit.
              </p>
              <label class="checkbox-label">
                <input type="checkbox" name="acpAutoApproveNativeBridgeTools" />
                Let agents on this machine use Copse's own tools without asking
              </label>
              <p class="field-hint">
                Copse's tools (GitHub, code search, changes, browser, web fetch) apply their own
                permission checks each time they run, so the extra prompt only asks twice. Turn off
                to be asked anyway.
              </p>
              <label class="checkbox-label">
                <input type="checkbox" name="worktreeAutoApproveEdits" />
                Skip approval for deletes, renames, and new folders in an isolated worktree
              </label>
              <p class="field-hint">
                A thread on an isolated worktree edits its own checkout and branch, never yours,
                so it applies these without asking. Threads on the shared checkout still ask, and
                so does any thread when the file changed underneath it or its work could not be
                backed up. Turn off to review every one.
              </p>
            </fieldset>

            <fieldset>
              <legend>Web and terminals</legend>
              <p class="settings-fieldset-desc">
                The agent can only reach the websites listed here. Anything else needs your
                approval first.
              </p>
              <label class="checkbox-label">
                <input type="checkbox" name="browserToolsEnabled" />
                Let the agent open and screenshot web pages in Copse
              </label>
              <p class="field-hint">
                Uses the browser built into Copse rather than asking you to install a separate one.
                Pages on this machine load straight away; anything else asks.
              </p>
              <label class="checkbox-label">
                <input type="checkbox" name="readTerminalEnabled" />
                Let the agent read your open Shells tabs
              </label>
              <p class="field-hint">
                When on (the default), the agent can read a Shells tab open in this chat, and you
                can add one to a message with <code>@shell</code>. Turn off to keep your terminals
                private.
              </p>
              <label class="checkbox-label">
                <input type="checkbox" name="shareTerminalHistoryEnabled" />
                Share command history across the project
              </label>
              <p class="field-hint">
                When on (the default), full-access Bash and Zsh terminals in this project use the same history
                file, so a command from one thread can be recalled in another. Fish keeps its normal
                shell-managed history. Turn off to keep each terminal's history separate. Confined project terminals do not save command history.
              </p>
              <label class="checkbox-label">
                <input type="checkbox" name="webAllowUserApproval" />
                Ask before allowing a new website
              </label>
              <label>
                Allowed websites
                <textarea
                  class="settings-code-input"
                  name="webAllowedOrigins"
                  rows="6"
                  spellcheck="false"
                  placeholder="https://example.com"
                ></textarea>
                <span class="field-hint">
                  One per line. Whole sites work too, such as
                  <code>https://*.duckduckgo.com</code>. This machine and DuckDuckGo are allowed by
                  default.
                </span>
              </label>
              <label class="checkbox-label">
                <input type="checkbox" name="providerAllowUserApproval" />
                Ask before allowing a new provider address
              </label>
              <label>
                Allowed provider addresses
                <textarea
                  class="settings-code-input"
                  name="approvedProviderHosts"
                  rows="4"
                  spellcheck="false"
                  placeholder="api.together.xyz"
                ></textarea>
                <span class="field-hint">
                  Host names only, one per line, that a provider you added yourself may use.
                  Built-in providers and this machine are always allowed. Adding a provider prompts
                  you to approve its address while this is on.
                </span>
              </label>
            </fieldset>

            <fieldset>
              <legend>Commit signing</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="gitCommitSshAgentSocketAccess" />
                Allow signed commits (macOS)
              </label>
              <p class="field-hint">
                On by default: Copse's system SSH signer signs commits with your key through
                ssh-agent without asking, and re-checks a changed key, signer or socket before
                using it again. Git hooks keep their sandbox, with no ssh-agent access. To confirm
                each signature, set git_commit to Always ask in Tool Permissions. Off: no further
                ssh-agent signing, and a configured key file signs only after a separate approval
                for each commit. Key contents are never sent to the agent, and custom signing
                programs run with ordinary project access. Scoped signing is macOS only.
              </p>
            </fieldset>

            <fieldset>
              <legend>Upstream updates</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="backgroundDefaultBranchFetch" />
                Fetch each project's default branch in the background
              </label>
              <p class="field-hint">
                Copse fetches origin's default branch hourly and when a thread starts, so new
                threads begin from current code. It updates only its stored copy of origin's branch;
                your checkout and branches are never changed. The fetch uses your Git credentials
                but ignores the project's Git configuration. Turn off to stop contacting origin;
                threads then start from your last fetch.
              </p>
            </fieldset>
          </section>
`

export const permissionsFields: readonly SettingField[] = [
  { name: 'gitCommitSshAgentSocketAccess', kind: 'checkbox', default: true, save: true },
  { name: 'browserToolsEnabled', kind: 'checkbox', default: true, save: true },
  { name: 'readTerminalEnabled', kind: 'checkbox', default: true, save: true },
  {
    name: SHARE_TERMINAL_HISTORY_ENABLED_SETTING,
    kind: 'checkbox',
    default: SHARE_TERMINAL_HISTORY_ENABLED_DEFAULT,
    save: true,
  },
  { name: 'acpAutoApproveEditsWithBackup', kind: 'checkbox', default: true, save: true },
  { name: 'acpAutoApproveNativeBridgeTools', kind: 'checkbox', default: true, save: true },
  { name: 'worktreeAutoApproveEdits', kind: 'checkbox', default: true, save: true },
  { name: 'backgroundDefaultBranchFetch', kind: 'checkbox', default: true, save: true },
  {
    name: SANDBOX_READ_TOOLCHAINS_SETTING,
    kind: 'checkbox',
    default: SANDBOX_READ_TOOLCHAINS_DEFAULT,
    save: true,
  },
  {
    name: SANDBOX_READ_CACHES_SETTING,
    kind: 'checkbox',
    default: SANDBOX_READ_CACHES_DEFAULT,
    save: true,
  },
  {
    name: SANDBOX_READ_APPROVED_FOLDERS_SETTING,
    kind: 'checkbox',
    default: SANDBOX_READ_APPROVED_FOLDERS_DEFAULT,
    save: true,
  },
  {
    name: SANDBOX_READ_WORKSPACE_ONLY_SETTING,
    kind: 'checkbox',
    default: SANDBOX_READ_WORKSPACE_ONLY_DEFAULT,
    save: true,
  },
  { name: 'guardedYoloContainFirst', kind: 'checkbox', default: false, save: true },
  { name: 'safetyClassifierEnabled', kind: 'checkbox', default: true, save: false },
  { name: 'autoRunSandboxCommands', kind: 'checkbox', default: true, save: false },
  { name: 'webAllowUserApproval', kind: 'checkbox', default: true, save: false },
  { name: 'providerAllowUserApproval', kind: 'checkbox', default: true, save: false },
  { name: 'safetyExternalDenyThreshold', kind: 'number', default: 1, save: false },
]
