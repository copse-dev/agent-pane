import type { SettingField } from './fields.ts'
import { DEVELOPER_MODE_SETTING } from '@shared/developer-mode.ts'

export const experimentalMarkup = `
          <section class="settings-section" data-section="experimental">
            <h3>Experimental</h3>
            <p class="settings-section-desc">
              Early, opt-in features that are still being explored. They may change or be removed,
              and are off by default.
            </p>

            <fieldset id="animated-explainers-settings">
              <legend>Animated explainers</legend>
              <p class="field-hint">
                Ask “explain X” in a chat to get a captioned animation. Copse chooses a style,
                writes the captions and checks the result before sharing it. Playback is silent;
                creation can take a few minutes.
              </p>
              <p class="field-hint">
                Enable Animated explainers in Canvas and explainers' plugin settings below.
              </p>
              <div class="settings-action-row">
                <button type="button" class="ui-btn ui-btn-secondary" id="animated-explainers-manage">
                  Open explainer settings…
                </button>
              </div>
            </fieldset>

            <fieldset>
              <legend>Remote System One models</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="remoteSystemOneModelsEnabled" />
                Connect Copse computers to share local models
              </label>
              <p class="field-hint">
                After saving, open Machines to pair computers on the same network and choose which
                models to share. No SSH is needed. Turning this off stops sharing and remote calls;
                saved pairings stay available to reconnect or remove.
              </p>
            </fieldset>
            <div id="settings-mobile-companion-host" class="settings-mount"></div>
            <div data-testid="mobile-keep-connected" class="mobile-companion-keep-connected" hidden>
              <label class="checkbox-label">
                <input type="checkbox" name="mobileConnectedWhileClosed" />
                Keep the phone connected after Copse closes
              </label>
              <p class="field-hint">
                Phones you have already paired keep reaching this computer on your local network
                while Copse is closed: they can read your threads, send messages and answer
                approvals. Pairing a new phone still needs Copse open. Off by default. Not available
                on Windows yet.
              </p>
            </div>

            <fieldset>
              <legend>Remote desktop viewer</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="vncEnabled" />
                Show the Desktop pane
              </label>
              <p class="field-hint">
                View a VNC desktop on this machine, on a saved SSH machine, or found nearby on your
                network, plus booted iOS Simulators and Android emulators. Connections start
                view-only; turn on control to send keyboard and pointer input. Clipboard is not
                shared.
              </p>
            </fieldset>

            <fieldset>
              <legend>Deferred worktrees</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="deferredWorktreesEnabled" />
                Create a worktree only when the agent needs to write
              </label>
              <p class="field-hint">
                Applies across Copse to new threads using automatic checkout: eligible agents read
                your checkout first and get an isolated worktree before writing. Explicit worktree
                choices and agents installed on this device still create one up front. Existing
                threads, and projects with worktrees off, keep their checkout.
              </p>
            </fieldset>

            <fieldset data-testid="turns-run-in-host-settings">
              <legend>Background turn host</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="turnsRunInHost" />
                Run each turn in a background process, so a crash of Copse does not stop it
              </label>
              <p class="field-hint">
                Turns run in a separate Copse process that keeps going if this window or the app
                quits or crashes, and Copse follows them when it opens again. Its approvals, staged
                edits and SSH questions come to this window as usual. ChatGPT plan models, external
                coding agents and automations still run in the app. Takes effect when Copse next
                starts.
              </p>
            </fieldset>

            <fieldset>
              <legend>Brokered GitHub credentials</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="githubCredentialBrokerEnabled" />
                Keep your GitHub token out of agent commands
              </label>
              <p class="field-hint">
                Agent shell commands and background tasks on this computer no longer receive
                <code>GH_TOKEN</code> or <code>GITHUB_TOKEN</code>. Inside the sandbox, their
                <code>gh</code> calls can only read and go through Copse instead, which adds your
                GitHub login for <code>api.github.com</code> only. Not covered: <code>git</code>
                over HTTPS, SSH workspaces, and Linux commands inside the sandbox.
                A command you approve outside the sandbox does not go through Copse: its
                <code>gh</code> uses your gh login from disk.
              </p>
            </fieldset>

            <fieldset>
              <legend>Review before sending</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="protectedConfirmationsEnabled" />
                Review desktop messages in a separate window before sending
              </label>
              <p class="field-hint">
                Shows the message, target model and context in an isolated window. This does not change
                confirmations for tools, settings, or other actions.
              </p>
            </fieldset>

            <fieldset>
              <legend>Copse machines</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="copseMachinesEnabled" />
                Let Copse start machines for threads to run on
              </label>
              <p class="field-hint">
                Adds "Copse machines" to Settings → Machines. A Copse machine is a container that
                Copse starts on this computer's Docker and adds to your SSH hosts, so threads can
                run there like on any SSH host. It reaches the internet only through Copse's
                gateway, which admits GitHub, destinations you allow for the machine, and the
                model providers of keys you let its turns take.
              </p>
            </fieldset>

            <fieldset>
              <legend>Unattended container runs</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="containerRunsEnabled" />
                Let a thread run unattended inside a disposable container
              </label>
              <p class="field-hint">
                Adds "Run unattended in a container" to the message box menu. The run works on a
                snapshot of the thread's checkout without prompts and brings its commits back for
                you to apply. Built-in models still infer on the desktop, so their keys and sign-in
                tokens stay there. Installing dependencies (on by default, per run) lets it reach
                the npm registry, GitHub and Electron's download hosts. Needs Apple container or
                Docker; the first run builds the worker image. External coding agents use their
                selected API key, or your Codex or Gemini sign-in copied in if you opt in per run.
              </p>
            </fieldset>

            <fieldset>
              <legend>Code mode</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="codeModeEnabled" />
                Let the agent run TypeScript in a container
              </label>
              <p class="field-hint">
                Gives the agent a run_code tool. Each thread gets its own container with no network
                and none of your files; code there reads the thread's files only through Copse's
                read-only tools, which still ask wherever they normally would. Cells run without
                asking. One spare container stays running while this is on. Needs Apple container
                or Docker; turning it on builds a small image the first time.
              </p>
            </fieldset>

            <fieldset>
              <legend>Plans</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="planModeEnabled" />
                Show "Start planning" in the message box
              </label>
              <p class="field-hint">
                Breaks a task into a living plan with explicit steps and acceptance criteria before
                the agent starts. While a plan is active, coding agents and container, remote or
                plugin-hosted agents can't run, and a step's "done" is the agent's word, not a
                verified check.
              </p>
            </fieldset>

            <fieldset>
              <legend>Model classifier</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="modelClassifierEnabled" />
                Let the agent get a best-fit model recommendation for a task
              </label>
              <p class="field-hint">
                Lets the agent judge how hard a task is and name one of your configured models that
                suits it, so simple work goes to a cheap, fast model and the hard problems get a top
                one. To judge, it sends the task description to your Background questions or Small
                tasks model, or to your chat model when those can't answer, which can add a little
                usage. Advice only: it never switches the model you are using.
              </p>
            </fieldset>

            <fieldset>
              <legend>Delegating steps</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="orchestrationStrategyEnabled" />
                Let the agent hand implementation steps to a cheaper model
              </label>
              <p class="field-hint">
                The opposite of the advisor: your chat model plans, then hands each step and its
                context to a cheaper, faster model that edits. Each step returns a report and a
                summary of changes for the chat model to review.
              </p>
              <label class="field-label" for="orchestrationWorkerModel">Worker model</label>
              <select id="orchestrationWorkerModel" name="orchestrationWorkerModel">
                <option value="">(loading…)</option>
              </select>
              <p class="field-hint">
                How to choose the model that carries out the delegated steps — resolved against
                your configured providers each time a step is handed off. Prefer a rule that lands
                cheaper and faster than your chat model.
              </p>
            </fieldset>

            <fieldset>
              <legend>Developer mode</legend>
              <label class="checkbox-label">
                <input type="checkbox" name="developerMode" />
                Enable developer mode
              </label>
              <p class="field-hint">
                Shows Hooks in Sources, the conversation diagnostics menu, and View &gt; Developer
                Tools. The optional <code>Ctrl+Shift+I</code> shortcut is a separate plugin.
              </p>
            </fieldset>

            <fieldset id="experimental-plugins-fieldset" hidden>
              <legend>Experimental plugins</legend>
              <p class="settings-fieldset-desc">
                Plugins whose behavior and compatibility may change. These are also available
                under Customise. Changes here apply immediately.
              </p>
              <span class="lmstudio-test-status plugins-load-status" role="status"></span>
              <div id="experimental-plugins-list" class="plugins-group">
                <span class="plugins-empty">Loading…</span>
              </div>
            </fieldset>
          </section>
`

export const experimentalFields: readonly SettingField[] = [
  // Moved into the Mobile Companion section, which shows it only while that is on.
  { name: 'mobileConnectedWhileClosed', kind: 'checkbox', default: false, save: false },
  { name: 'remoteSystemOneModelsEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'vncEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'modelClassifierEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'deferredWorktreesEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'containerRunsEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'copseMachinesEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'turnsRunInHost', kind: 'checkbox', default: false, save: true },
  { name: 'codeModeEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'planModeEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'githubCredentialBrokerEnabled', kind: 'checkbox', default: false, save: true },
  { name: 'protectedConfirmationsEnabled', kind: 'checkbox', default: false, save: false },
  { name: 'orchestrationStrategyEnabled', kind: 'checkbox', default: false, save: true },
  { name: DEVELOPER_MODE_SETTING, kind: 'checkbox', default: false, save: true },
]
