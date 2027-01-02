# Plan status

Plans stay in this directory after delivery because they record design rationale,
implementation traps, and deferred decisions. Start new work in its own issue or PR and link back
to a resolved plan when its history is useful.

## How to read the index

- **Proposed** — the named outcome is still a design or a prototype.
- **Active** — implementation or a tracked follow-up is in progress.
- **Resolved** — the scoped outcome is on `main`. Listed follow-ups have separate owners.
- **Partial / deferred** — a useful slice shipped. Remaining work is parked.
- **Superseded** — a newer plan owns the work.
- **Reference** — background and dated audits. Check the date before relying on a finding.

This index was reconciled on **2026-12-21** against `main` at `c0b876c9a`. Each plan in this
directory has one row. Links in the tracking column point to related work. Recheck live
issues before starting work. Use the [current architecture map](../../site/architecture.html)
for implementation ownership. Earlier task briefs are in [spikes](../spikes/).

## Active

| Plan                                                                                          | Status                            | Tracking and current state                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ACP agents over SSH](acp-over-ssh.md)                                                        | Active (Phase 1 shipped)          | The opt-in ControlMaster path shipped in [#1202]. The SSH worker can host coding agents ([#4594]). Check the agent and transport limits in this plan before extending tool forwarding. Port forwarding has its own tracker [#771].                                                                                                             |
| [ACP session continuity](acp-session-continuity.md)                                           | Active                            | Working directory changes, local session reattachment and Claude Code / Codex session import ([#4497]) are implemented. The pool consumes stored session IDs. Treat full replay, discovery across adapters and a durable `copse --acp` as separate milestones.                                                                                 |
| [Agent Plugins as the portable pack format](agent-plugins-migration.md)                       | Active (runtime landed)           | Discovery and activation (A) and the rename (C) landed; the install lifecycle shipped with the [marketplace plan](feature-pack-marketplace.md). Built-in manifest conversion (B1/B2) and canonical fire-site dispatch for external SDK function hooks remain; see [plugins](../plugins.md) and [the SDK](../../packages/plugin-sdk/README.md). |
| [Apple container desktop](apple-container-desktop.md)                                         | Active (experimental)             | [#4127] introduced the isolated desktop. [#4161] exercised the authenticated ACP bridge. Keep the host-child prototype [#4118] parked and the device limits explicit.                                                                                                                                                                          |
| [Automations](automations.md)                                                                 | Active (experimental)             | The default-off `copse.automations` plugin, schedule editor, local ticker and **Run now** shipped; event triggers build on it. Durable/headless execution belongs to [#1079]; default-on readiness is [#3071].                                                                                                                                 |
| [Client/server split](client-server-split.md)                                                 | Active                            | The desktop protocol, host-backed turns, shared browser chat ([#4656]) and [desktop shell client](desktop-shell-client.md) are implemented in stages. [#2312] still owns the general client boundary and repository split.                                                                                                                     |
| [Copse engineering workflows](copse-engineering-workflows.md)                                 | Active                            | Opt-in Copse workflows replaced the bundled pstack in [#3926]. A matched real-model evaluation is required before any default-on change.                                                                                                                                                                                                       |
| [Copse Reviewer](copse-reviewer.md)                                                           | Active (Phases 0–5 landed)        | `@copse/review` and the app/CI surfaces landed ([#2849], [#3604]). B8's 85% Martian-offline precision target is unmeasured and the open decisions remain.                                                                                                                                                                                      |
| [Custom subagents](custom-subagents.md)                                                       | Active (P1–P2 landed)             | Discovery, Settings visibility and explicit `/name` invocation shipped in [#1860]; named native workers in [#3897]. [#1819] is closed, so P3–P8 (Codex TOML, gated auto-delegation, plugin agents, background runs) need a new tracking issue.                                                                                                 |
| [Dark-factory PR orchestrator](dark-factory-pr-orchestrator.md)                               | Active (sensor foundation)        | The experimental `copse.dark-factory` plugin and its supervisor sensor are on `main`; the decision record is [#960]. Fleet discovery, GitHub observations, history, incidents and actuators remain.                                                                                                                                            |
| [Deferred approvals](deferred-approvals.md)                                                   | Active (D0–D1 landed)             | Prompt-cause instrumentation, the defer outcome and durable queue, scheduled first-turn deferral and a read-only Context list are implemented. D2 review surface, D3 loop behaviour and D4 consumers with approved-action replay remain.                                                                                                       |
| [Deferred thread worktrees](deferred-thread-worktrees.md)                                     | Active (prototype, opt-in)        | Settings → Experimental → Deferred worktrees ([#3241], [#3568]). The plan's "known gaps before default" list is the remaining work; refs [#4004].                                                                                                                                                                                              |
| [Demo links](demo-links.md)                                                                   | Active                            | The plan landed in [#986] and the browser-hosted renderer in [#989]. A gallery and broader scenario picker (M1) remain.                                                                                                                                                                                                                        |
| [Desktop shell as a client](desktop-shell-client.md)                                          | Active (experimental)             | R11 has client-only main ([#4679]), host-owned background tasks ([#4681]), native operations ([#4686]), a driven shell ([#4691]) and relaunch coverage ([#4692]). Protected prompt review in the shell remains a separate gate.                                                                                                                |
| [Documentation site](docs-site.md)                                                            | Active (draft)                    | Draft [#4805] links a nine-page guide from the header on phones and desktops. Check publication and cover worktrees, reviewing edits and privacy.                                                                                                                                                                                              |
| [Edit thread history](edit-thread-history.md)                                                 | Active                            | The initial manual editing release is on `main` ([#3314]); the listed hardening follow-ups remain.                                                                                                                                                                                                                                             |
| [Event-driven automations](event-driven-automations.md)                                       | Active (partly implemented)       | The durable inbox, PR/issue-label/CI adapters and delivery history shipped (2026-10-07 update); CI and review-comment bots over all open PRs added 2026-11-25. Open: unattended approvals, local-task adapter, job-level check filters, per-definition cost allowance, CI-bot self-retrigger beyond the per-PR cap, webhooks.                  |
| [Execution runtime security](execution-runtime-security.md)                                   | Active (partial)                  | R1 shipped the adapter and process audit ([#4379]). R2 shipped experimental local GitHub brokering ([#4380]). [#4376] tracks the remaining prompt display and SSH work. R3–R6 remain proposed.                                                                                                                                                 |
| [Feature-pack marketplace](feature-pack-marketplace.md)                                       | Active (first slice implemented)  | Install, pin, update and rollback for pinned, unsigned skills/MCP packages are implemented (`plugin-install-service.ts`). Signing and publisher verification, arbitrary index URLs, update channels and executable installs remain; refs [#4003] ([#1082] closed).                                                                             |
| [First-class video input and visual evidence](first-class-video-input-and-visual-evidence.md) | Active                            | Refs [#2694]. U1, the browser portion of U5 and a first U6 slice shipped. ACP publication, frame sequences and clips, U2–U4 and U7–U12 remain.                                                                                                                                                                                                 |
| [Headless automation contract](headless-automation-contract.md)                               | Active (Phases 0–1 landed)        | The contract, schema and benchmark are on main. [#4058] fixed text replacement. Keep the persisted turn and ACP round trips open. Choose CLI output with a consumer. [#1095] closed unmerged.                                                                                                                                                  |
| [Hooks and feature packs](hooks-and-feature-packs.md)                                         | Active (platform landed)          | Canonical hooks, dialect adapters (`packages/hooks-dialects`) and the plugin lifecycle are implemented; its decisions log is binding. Remaining: C5 `loop_limit` enforcement, P15 ([#1336]), P16 and canonical fire-site dispatch for SDK function hooks.                                                                                      |
| [Industry benchmarks](industry-benchmarks.md)                                                 | Active                            | Refs [#752]. Deterministic corpora and the Phase-2 headless harness ([#753]) plus the Terminal-Bench and SkillsBench lanes (`bench:terminal:*`, `bench:skills:*`) are on `main`. Running benchmarks on the real agent path is [#1272].                                                                                                         |
| [Knowing what your agents are doing](mission-control.md)                                      | Active (slice 1 landed)           | The overlay and [new-thread screen](new-thread-activity-screen.md) share Activity. The screen filters by project. Search, explicit disposition, stalled detection, row delivery state, notifications and cross-window aggregation remain.                                                                                                      |
| [Library splits](library-splits.md)                                                           | Active (extractions landed)       | Refs [#2303]. Host-independent packages include std, shell-guard, thread-store, hooks-dialects, plugin-sdk, procwatch, store-kit, review and remote-protocol alongside agent, llm and plan-usage. Remaining: [#2310]–[#2313].                                                                                                                  |
| [Linux sandbox rollout follow-ups](linux-sandbox-rollout-followups.md)                        | Active                            | Items 1–3 and 5 are resolved. [#4735] separated desktop artifacts from the browser run. Keep item 4 (screenshot changes) and item 6 (platform assumptions) open.                                                                                                                                                                               |
| [Local turn worker](local-turn-worker.md)                                                     | Active (resident host)            | The quit and reattach path ([#4489], [#4492]) grew into a resident turn host. Host execution is the default ([#4673]) and background tasks live there ([#4681]). Follow the remaining protocol and lease limits in the [worker roadmap](harness-worker-roadmap.md).                                                                            |
| [Long-horizon tasks](long-horizon-tasks.md)                                                   | Active (experimental scaffold)    | Refs [#558]. The off-by-default `copse.long-horizon-tasks` plugin ([#561], [#1084]) and supervised wakes ([#3900]) are on `main`. Commit cadence, status surfacing and CI-loop integration remain.                                                                                                                                             |
| [Main gate shaping](main-gate-shaping.md)                                                     | Active (shadow running)           | Item 2 of [recovery throughput](recovery-throughput.md). The shadow report has run since 2026-10-17 with no policy change. The four-week shadow and its qualifying replays come first; any gate change lands as its own PR.                                                                                                                    |
| [Mobile web experience](mobile-web-experience.md)                                             | Active (experimental)             | The opt-in companion supports pairing, chat and one-shot decisions. A paired phone can reach the turn host after Copse closes ([#4612], [#4614], [#4615]). Keep physical-device acceptance, diff reading and certificate setup under [#659].                                                                                                   |
| [Model classifier](model-classifier.md)                                                       | Active                            | Refs [#557] (closed) and follow-ups [#4001]. **Match task** primary routing ([#3594]) and cost-aware tier selection ([#920]) are on `main`, plus an experimental advisory tool. `suggest_model` shares the assessment and configured pool; subagent routing, outcome feedback and latency metadata remain.                                     |
| [Model roles and defaults](model-roles-and-defaults.md)                                       | Active                            | Phases 0–2 and the Phase-3 backend foundation are on `main` through [#754] and [#1018]. Generalized download UI and light evals remain.                                                                                                                                                                                                        |
| [Native parent-turn steering](native-parent-steering.md)                                      | Active (native only)              | The native parent loop can accept steering notes with protected review ([#4328]). Keep adapter coverage and the documented delivery and restart limits under [#658].                                                                                                                                                                           |
| [One Machines model: SSH as the spine](multi-machine-access.md)                               | Active                            | Makes SSH the one way a desktop Copse reaches another computer, and shows each machine once. M1a–M1e (SSH setup) and M2 (one Machines list) are on `main`; M3 (paired-machine models over SSH) is [#4419]. Each slice is its own PR, except M1c and M1d, which shipped together in [#4412]. M4 lists three decisions it does not take.         |
| [Plan Mode and rewind](plan-mode-and-rewind.md)                                               | Active                            | Refs [#1080]. The living plan workflow (editable revisions, approval, completion evidence) is on `main` ([#3747]); prompt-boundary rewind remains.                                                                                                                                                                                             |
| [Plugin capability API](plugin-capability-api.md)                                             | Active                            | Stage 1 is implemented, with first-party session-only previews for approvals ([#3847]) and activity and navigation ([#3888]). Provider registration, consent and transports, projections and compatibility evidence (stages 2–5) remain.                                                                                                       |
| [PR panel GitHub parity](pr-panel-github-parity.md)                                           | Active                            | PR 1 shipped in `3580a0f19`. Inline threads, Address, reply and resolve/reopen (3a and 4) shipped in [#4491]. Top-level comments, pagination, durable drafts, CI controls, commits, merge readiness and discovery remain. See [unified review](unified-change-review.md).                                                                      |
| [Project worktree preparation](project-worktree-preparation.md)                               | Active                            | The foundation ([#2388]) and JS, uv/pip, Go and Cargo adapters are on `main`. JVM, .NET, Ruby and PHP adapters remain under [#2655].                                                                                                                                                                                                           |
| [Release-readiness milestone 2](release-readiness-milestone-2.md)                             | Active portfolio                  | The [live milestone](https://github.com/copse-dev/agent-pane/milestone/2) owns release status. [#802] closed on 13 November. Nine items remain open at the audit date, including the aged-profile test [#994], accessibility [#1369] and excluded-test tracking [#2719].                                                                       |
| [Renderer XSS containment](renderer-xss-containment.md)                                       | Active                            | Ordinary and terminal links have a single confirmation ([#4721]). Keep the remaining protected-action review and acceptance cases open. A merged prompt change covers only its own surface.                                                                                                                                                    |
| [Roadmap: one harness worker that runs anywhere](harness-worker-roadmap.md)                   | Active portfolio                  | The resident host, SSH and ACP turns, phone and browser clients, machine hand-off and desktop shell all have implementations. The roadmap records the remaining limits and exit gates. See [#4673], [#4594], [#4664] and [#4692].                                                                                                              |
| [Running a thread inside a container](thread-in-container.md)                                 | Active (experimental on main)     | Docker and Apple container runs are experimental. Container runs can outlive the app ([#4496]). Use the [worker roadmap](harness-worker-roadmap.md) for protocol convergence. Real-provider evidence, replay review and hardening remain.                                                                                                      |
| [Sandboxed artifact image downloads](sandboxed-artifact-image-downloads.md)                   | Active (Linux partial)            | Main no longer fetches remote artifact images: a per-job host with its own ASRT manager and egress proxy runs a credential-free confined downloader ([#4030]). Linux is partially validated (seccomp Unix-socket filter off); macOS is unvalidated and Cursor's download origin unconfirmed; refs [#4005].                                     |
| [Screen capture and remote video](screen-capture-and-remote-video.md)                         | Active (P0 implemented)           | P0 (the bounded SSH binary-media foundation, U1 in the umbrella plan) shipped; P1–P5 are proposed. Ownership sits with the [first-class video plan](first-class-video-input-and-visual-evidence.md) and [#2694].                                                                                                                               |
| [Screenshot evidence reuse](screenshot-evidence-reuse.md)                                     | Active (shadow instrument landed) | The rendering-input identity is recorded as an observe-only CI artifact ([#3783]). Nothing reads it yet; the determinism measurement must clear its threshold before a separate reuse-policy PR.                                                                                                                                               |
| [Settings transparency](settings-transparency.md)                                             | Active                            | The Sources panel and instruction parity ([#635]) and Cursor rule scoping ([#900]) shipped. Honouring `.claude/settings.json` `permissions`/`env` keys ([#639]) and Cursor "Rules for AI" import ([#638]) remain.                                                                                                                              |
| [Shipping quality roadmap](sdlc-improvement-roadmap.md)                                       | Active                            | Refs [#1373]; based on the [2026-09-20 assessment](../sdlc-review-2026-09-20.md). R01 ([#2718]) and R11 ([#2520]) are closed. R02–R10, R13, R14 and the R03 owner/expiry work ([#2719]) remain.                                                                                                                                                |
| [UI kit](ui-kit.md)                                                                           | Active                            | `.ui-btn*` CSS and light-DOM `<copse-ui-actions>` / `<copse-ui-field>` are on `main` ([#1150]), and the Browser/Terminals pane-tabs shell shipped in [#3944]. The list+viewer shell remains; Shadow DOM is deferred.                                                                                                                           |
| [VNC remote desktop](vnc-remote-desktop.md)                                                   | Active (V0/V1 first release)      | The opt-in, read-only Desktop pane connects to loopback or an SSH workspace through loopback-only forwards and bundled noVNC. Reconnect reconciliation, a generic browser consumer and the live-host harness remain; V2+ input and agent control stay unimplemented.                                                                           |
| [Working at fleet scale](fleet-scale.md)                                                      | Active (partly implemented)       | C3 ([#1663]) and C7 ([#1667]) merged; C2 is covered by dated, owned quarantine entries ([#2720]); C1 started in [#3806]; P1 shipped as the Activity view and P2's sensor exists. C4–C6, P3–P6 and Part 3 remain.                                                                                                                               |

## Partial / deferred

| Plan                                                                    | Status             | Tracking and current state                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Advisor strategy](advisor-strategy.md)                                 | Partial / deferred | [#566] is closed; the scaffold ([#567]), plugin extraction ([#1090]) and token billing ([#918]) shipped. The out-of-scope follow-ups (native server tool, prompting and call cap) have no open issue.                                                                   |
| [Multiple main windows](multi-window-architecture.md)                   | Partial / deferred | Window registry, New Window, independent navigation and restart restoration are implemented and covered by `multiple-main-windows.e2e.ts`. The full concurrency/display matrix and profile/account work remain.                                                         |
| [Portable development environment](portable-development-environment.md) | Partial / deferred | The Apple Silicon preview is documented in [`portable-development.md`](../portable-development.md). Bundling Git, Python and the SDK, other hosts and user-data migration remain. Consolidation candidate with the drive-portability and device-bound-encryption plans. |
| [Recovery lessons and development throughput](recovery-throughput.md)   | Partial / deferred | Recovery tooling shipped with [#3770]. Its children [main gate shaping](main-gate-shaping.md) and [screenshot evidence reuse](screenshot-evidence-reuse.md) carry the remaining screenshot and CI proposals.                                                            |
| [SkillsBench](skillsbench.md)                                           | Partial / deferred | The Scaleway spike is implemented (`benchmarks/skillsbench/`, [#3279], [#3280]); a cohort study that can resolve a skill effect has not been run ([#1311], [#1315]).                                                                                                    |
| [Tauri + Servo migration](tauri-servo-migration.md)                     | Partial / deferred | The sidecar and separate [shell](https://github.com/copse-dev/tauri-shell) shipped as a prototype. Track the working client, native surfaces and relaunch checks under [R11](desktop-shell-client.md). Replacing Electron by default is a separate decision.            |
| [Terminal file links](terminal-file-links-improvements.md)              | Partial / deferred | File links and line/column navigation shipped in [#415]. Cwd-aware resolution is deferred.                                                                                                                                                                              |
| [Tool-output handling](tool-output-handling.md)                         | Partial / deferred | [#3415] shipped A and B. [#4052] fixed the command tail. Draft [#4806] retains failure lines from the middle of CI logs. Full output recovery and later designs remain open.                                                                                            |

## Proposed

| Plan                                                                        | Status                            | Tracking and current state                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [ACP adapter install lock](acp-adapter-install-lock.md)                     | Proposed                          | Auto-setup still installs adapters with a global npm install. Proposes a committed `acp-adapters.lock.json`, an app-owned install tree, `npm ci` integrity checks and a cooldown-gated CI promotion pipeline; extends [supply-chain-security.md](../supply-chain-security.md). |
| [Agent coordination](agent-coordination.md)                                 | Proposed (prototype, not enabled) | A runnable protocol prototype and scripted Electron demo ([#3238], `scripts/prototypes/agent-coordination/`). Nothing is enabled in the product.                                                                                                                               |
| [Autonomous debugging flow](autonomous-debugging-flow.md)                   | Proposed (Phase 0 landed)         | The Phase 0 regression harness (`eval:autonomy*`) shipped in [#1476]. Phases 1–5 reuse [#1079], [#656] and the existing eval owners rather than creating another umbrella.                                                                                                     |
| [Copse cloud workspaces](copse-cloud-workspaces.md)                         | Proposed                          | The app-level provision/attach workflow is not implemented; its SSH workspace and remote-e2e prerequisites have shipped.                                                                                                                                                       |
| [Device-bound profile encryption](device-bound-profile-encryption.md)       | Proposed                          | Touch ID-backed, device-bound profile keys; no code on `main`. Part of the portable-environment family with [drive portability](drive-portability-audit.md).                                                                                                                   |
| [Drive portability audit](drive-portability-audit.md)                       | Proposed                          | 2026-09-11 audit after [#2657]. Six slices remain (kit manifest and preflight, project relocation, controlled env, local-only policy, writer guard, offline bundle); overlaps [portable development](portable-development-environment.md).                                     |
| [Bring-your-own Managed Agents environments](managed-agent-environments.md) | Proposed                          | Nothing implemented; `managed-agents-client.ts` still hardcodes the Anthropic-hosted environment. P1 is a narrow per-project settings overlay.                                                                                                                                 |
| [MCP Apps host support](mcp-apps-support.md)                                | Proposed                          | [#611] is open. The legacy MCP-UI canvas is on by default ([#4082]). The standards-based host has separate acceptance criteria.                                                                                                                                                |
| [System-prompt context audit](system-prompt-context-audit.md)               | Proposed (findings only)          | The `Available tools:` roster (now in `agent-prompt-sections.ts`) still duplicates tool `description:` fields. Model-family prompt profiles ([#3323]) cover part of the provider-split notes.                                                                                  |
| [TypeSafe.ai decision engine](typesafe-ai-decision-engine.md)               | Proposed                          | Evaluation-first, default-off integration; Roadmap metadata is the only initial candidate. A generic `typesafe` classifier preset already exists ([#2975]); this plan still excludes permission and safety authority.                                                          |
| [Unattended runs on a contained runtime](unattended-runs.md)                | Proposed (partly overtaken)       | [`thread-in-container.md`](thread-in-container.md) prototypes the mode with the loop in the guest. Decisions 1 and 3 are to be revised together with that plan.                                                                                                                |

## Resolved

| Plan                                                                      | Status                            | Tracking and current state                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ACP client support](acp-client-support.md)                               | Resolved core                     | [#264] is closed. Protocol core, Settings, MCP/native-tool forwarding and the session pool shipped. Continuity is owned by [session continuity](acp-session-continuity.md), remote agents by [ACP over SSH](acp-over-ssh.md), and `terminal/*` by [#623].                                                                                          |
| [ACP tool provenance](acp-tool-provenance.md)                             | Resolved                          | [#1446] closed. [#4016] shipped stable tool identity and approval attribution. The separate Guarded Auto decision is recorded in [#4106].                                                                                                                                                                                                          |
| [Agent loop efficiency guards](agent-loop-efficiency-guards.md)           | Resolved                          | [#1433]: Fixes 0–5 and 0b. Explore results carry verbatim excerpts, `read_explored` quotes other explored lines, a plan closed on executed checks finalizes, repeated suite runs are damped, and todo checks cannot be faked. Follow-ups: the Fix 0 eval scenario and excerpting search hits. Fix 7 landed in [#3277]; [#1436]–[#1438] are closed. |
| [Auto-approval classifier](auto-approval-classifier.md)                   | Resolved                          | Deterministic allow-list of low-risk command shapes behind `shellAutoApprovalLevel` (default `read`). No model verdict participates.                                                                                                                                                                                                               |
| [Automation PR maintenance tools](automation-pr-maintenance-tools.md)     | Resolved                          | [#3989] added schedule-scoped grants and PR maintenance tools. The hand-off describes the author’s local setup at the time. Follow-up automation policy belongs in [Automations](automations.md).                                                                                                                                                  |
| [Background task supervisor](background-supervisor.md)                    | Resolved                          | [#1081] is closed; the shared durable supervisor (P1–P7) is on `main`. Campaign orchestration and A2A ([#1015]) are separate follow-ups.                                                                                                                                                                                                           |
| [Bounded skill dependencies](skill-dependencies.md)                       | Resolved                          | Shipped in [#3895], including child/ACP access.                                                                                                                                                                                                                                                                                                    |
| [CI base freshness](ci-base-freshness.md)                                 | Resolved                          | Reporting and bounded refresh shipped in [#2974]; [#2520] is closed. The enforcement decision belongs to [main gate shaping](main-gate-shaping.md).                                                                                                                                                                                                |
| [CI cancellation gate](ci-cancellation-gate.md)                           | Resolved                          | Shipped in [#2722]; [#2520] is closed.                                                                                                                                                                                                                                                                                                             |
| [CI status for branches without an open PR](branch-ci-status.md)          | Resolved                          | [#4189] added branch-scoped CI status, fallback when no PR exists and recovery from a mistaken history filter.                                                                                                                                                                                                                                     |
| [Classifier providers](classifier-providers.md)                           | Resolved                          | Shipped in [#2975]; user documentation is [`classifier-providers.md`](../classifier-providers.md).                                                                                                                                                                                                                                                 |
| [Command sandboxing routing](command-sandboxing-routing.md)               | Resolved                          | The safe trusted-command allow-list shipped in [#700]. Read-only and container tiers are deliberately deferred.                                                                                                                                                                                                                                    |
| [Context provenance](context-provenance.md)                               | Resolved                          | All four phases shipped ([#1827], [#1829], [#1828], [#1834]) with an injection steer-eval corpus ([#1837]). Prompt framing is defence in depth; permission behaviour belongs to [shell-permissions.md](../shell-permissions.md).                                                                                                                   |
| [Core CI workflow reads](core-ci-workflow-reads.md)                       | Resolved                          | [#4187] kept workflow list and detail reads available with the investigator plugin disabled.                                                                                                                                                                                                                                                       |
| [Demo links: per-PR previews](demo-links-per-pr-previews.md)              | Resolved                          | Same-repo PRs publish to `copse.dev/demo/pr-<n>/` through `demo-preview.yml`. Fork fallback and origin isolation are follow-ups.                                                                                                                                                                                                                   |
| [Doctrine compliance evals](doctrine-compliance-evals.md)                 | Resolved                          | Phase 1 ([#1146]) and the model-backed `eval:doctrine` matrix shipped; [#744] is closed. [#745] and [#750] are separate follow-ups.                                                                                                                                                                                                                |
| [Dynamic read-sandbox relaxation](read-outside-sandbox-relaxation.md)     | Resolved                          | Read-outside grants are implemented in `shell-tool.ts`; the plan records where the build diverged from the design.                                                                                                                                                                                                                                 |
| [Environment setup](environment-setup.md)                                 | Resolved                          | Phases 1–3 shipped in [#3950]. Classifier context is deliberately later work.                                                                                                                                                                                                                                                                      |
| [Event automation inbox](event-automation-inbox.md)                       | Resolved                          | Slice A of [#2594]: the admission/recovery inbox, installed at app startup by the branch CI adapter. Further work is tracked in [event-driven automations](event-driven-automations.md).                                                                                                                                                           |
| [Exact branch history and CI reads](exact-branch-history-and-ci-reads.md) | Resolved                          | [#4188] added revision selection in history and exact filters for runs. [#4189] covers branch status.                                                                                                                                                                                                                                              |
| [Finished-thread archival](thread-auto-archive.md)                        | Resolved                          | Shipped in [#3871]; follow-up work is [#3877].                                                                                                                                                                                                                                                                                                     |
| [Gate artifact backfill](gate-artifact-backfill.md)                       | Resolved (one-off record)         | The structured gate-evidence backfill from [#3815]; it is the main referrer of `evidence/`. Consolidation candidate with the other main-gate shadow docs.                                                                                                                                                                                          |
| [Isolated writable workers](native-writable-workers.md)                   | Resolved                          | `run_isolated_workers` shipped in [#3897].                                                                                                                                                                                                                                                                                                         |
| [Knowledge store](knowledge-store.md)                                     | Resolved core; surfacing deferred | [#645] is closed. The OKF store, roadmap and memories migrations ([#1088], [#1089]) are on `main`. Prompt-time knowledge surfacing is tracked by [#870].                                                                                                                                                                                           |
| [Local model tool schemas](local-model-nested-tool-schema.md)             | Resolved                          | [#4185] corrected the native tool schema that prevented a local-model request from starting.                                                                                                                                                                                                                                                       |
| [Machines and native remote model routing](machines-model-routing.md)     | Resolved (experimental)           | Experimental LAN System One model sharing shipped in [#3377]. Standalone packaging, an internet relay and two-machine validation are follow-ups.                                                                                                                                                                                                   |
| [Main gate replay report](main-gate-replay-report.md)                     | Resolved (runbook)                | The replay report pipeline shipped in [#3813]. Consolidation candidate under [main gate shaping](main-gate-shaping.md).                                                                                                                                                                                                                            |
| [Main gate report automation](main-gate-report-automation.md)             | Resolved (runbook)                | `gate-shadow-report.yml` runs daily ([#3814]). Consolidation candidate under [main gate shaping](main-gate-shaping.md).                                                                                                                                                                                                                            |
| [Main gate shadow: first slice](main-gate-shadow-first-slice.md)          | Resolved (runbook)                | The shadow artifacts shipped in [#3806]. Consolidation candidate under [main gate shaping](main-gate-shaping.md).                                                                                                                                                                                                                                  |
| [Native named workers](native-readonly-workers.md)                        | Resolved                          | Read-only named workers shipped in [#3897].                                                                                                                                                                                                                                                                                                        |
| [New-thread activity screen](new-thread-activity-screen.md)               | Resolved                          | Every slice merged by 2026-10-11 ([#3455]–[#3588]). Its "intentionally left" items are optional.                                                                                                                                                                                                                                                   |
| [OpenAI cloud agent prototype](openai-cloud-agent-prototype.md)           | Resolved (experimental)           | Shipped in [#3584]. Live OpenAI inference and GitHub push validation are still outstanding.                                                                                                                                                                                                                                                        |
| [OpenAI service tier surface](openai-service-tier-surface.md)             | Resolved                          | Settings → Providers → OpenAI offers a Project default / Standard / Flex / Fast picker; actual response tiers drive the pricing from [#2759].                                                                                                                                                                                                      |
| [Orchestration strategy](orchestration-pattern.md)                        | Resolved                          | The experimental, off-by-default scaffold shipped in [#969].                                                                                                                                                                                                                                                                                       |
| [Package firewall](package-firewall.md)                                   | Resolved (phase 1)                | The in-repo firewall replaced `sfw` in [#3915]. Bun/RubyGems detection, strict mode and metadata filtering are unfiled follow-ups.                                                                                                                                                                                                                 |
| [Per-thread worktrees](thread-worktrees.md)                               | Resolved                          | [#869] is closed; the stack from [#1029] onward is on `main`. Residual work lives in [#1882], [#2475] and [#2476].                                                                                                                                                                                                                                 |
| [Product announcements](product-announcements.md)                         | Resolved                          | Once-per-profile announcements are implemented; the plan doubles as the how-to for adding one.                                                                                                                                                                                                                                                     |
| [Provider host allow-list](provider-host-allowlist.md)                    | Resolved                          | [#438] is closed; the policy and Settings UI shipped in [#876].                                                                                                                                                                                                                                                                                    |
| [Recoverable edit checkpoints](recoverable-edit-checkpoints.md)           | Resolved                          | Shipped in [#2629].                                                                                                                                                                                                                                                                                                                                |
| [Referenced-path instruction discovery](nested-instruction-discovery.md)  | Resolved                          | Bounded per-turn ancestor reads for nested `AGENTS.md`.                                                                                                                                                                                                                                                                                            |
| [Remote e2e development loop](remote-e2e-dev-loop.md)                     | Resolved                          | M0–M4 shipped in [#972], with registry-backed startup improvements in [#980].                                                                                                                                                                                                                                                                      |
| [Roadmap plans](roadmap-plans.md)                                         | Resolved core                     | The roadmap and linked living-plan workflow shipped. [#3103] fixed project routing. Verify the remaining readiness checks in [#3072] before changing defaults. [#2496] tracks repository backup.                                                                                                                                                   |
| [Sandbox network scope isolation](sandbox-network-scope-isolation.md)     | Resolved (Phases 1–5)             | Probe teardown, scope labelling, capability-based gating, a probe helper process and per-agent host processes for pooled ACP sessions all shipped.                                                                                                                                                                                                 |
| [Shared Apple and Android app running](unified-app-run.md)                | Resolved                          | Shipped in [#2677], following [#2667].                                                                                                                                                                                                                                                                                                             |
| [SSH remote repositories](ssh-remote-repo.md)                             | Resolved core                     | The remote workspace stack shipped in [#942] and ACP-over-SSH Phase 1 in [#1202]. Remote port forwarding ([#771]) and semantic indexing remain separate.                                                                                                                                                                                           |
| [Thread action assessment](thread-action-assessment.md)                   | Resolved                          | [#4081] shipped durable advisory assessments and Needs action sorting. Future plugin access is a separate decision.                                                                                                                                                                                                                                |
| [Thread layout stability](thread-layout-stability.md)                     | Resolved core                     | The disclosure policy, stable reconciliation and reading-anchor preservation are on `main` (f9989cb26, [#3967]). Scroll coalescing and an always-compact comparison remain optional experiments.                                                                                                                                                   |
| [Thread referencing](thread-referencing.md)                               | Resolved core                     | [#647] shipped the filesystem-native store and `@` references; lazy loading closed with [#998]. Streaming partial persistence remains separate.                                                                                                                                                                                                    |
| [Unified change review](unified-change-review.md)                         | Resolved core                     | [#4300] unified local and GitHub subjects. Review threads and staging followed in [#4491]. Use [GitHub parity](pr-panel-github-parity.md) for remaining GitHub work. Private asides, local findings and manual merges need their own contracts.                                                                                                    |

## Superseded

| Plan                                                          | Status     | Tracking and current state                                                                                                                                                                                               |
| ------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Cross-device offload](cross-device-harness-offload.md)       | Superseded | This design introduced the ownership model. Its lease, attach and hand-off work now has implementations and explicit limits in the [worker roadmap](harness-worker-roadmap.md) and [local worker](local-turn-worker.md). |
| [Markdown renderer hardening](markdown-renderer-hardening.md) | Superseded | The renderer moved to [`@copse/streaming-markdown`](https://github.com/copse-dev/streaming-markdown), now consumed at 1.x; sanitization, fuzzing and conformance are owned upstream.                                     |

## Reference

| Plan                                                                        | Status                     | Tracking and current state                                                                                                                                     |
| --------------------------------------------------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ACP v2 execution boundary](acp-v2-execution-boundary.md)                   | Reference                  | The contract decision in [#3830] is accepted. Its version-independent work continues in the linked plans. Keep this as the rationale.                          |
| [Background agents capability map](background-agents-capability-map.md)     | Reference (2026-07-30)     | Audit against the background-agents.com primitives. The supervisor and event triggers have shipped since, so several gaps are partly closed.                   |
| [Codex OSS architecture comparison](codex-oss-architecture-comparison.md)   | Reference (2026-07-19)     | Historical comparison ([#1036]); ownership moved to [execution runtime security](execution-runtime-security.md).                                               |
| [Codex workflow audit](recent-codex-workflow-audit-2026-11-06.md)           | Reference (2026-11-06)     | [#4210] records conversation-read and SSH prompt fixes and the remaining live evaluation gaps.                                                                 |
| [Competitive landscape](competitive-landscape.md)                           | Reference (2026-07-27)     | Snapshot of seven products next to Copse, supporting the [control-surface audit](user-control-surface-gaps.md). Mixed source confidence.                       |
| [Default-on readiness](default-on-readiness.md)                             | Reference (2026-09-25)     | The canvas graduated in [#4082]. Check the [plugin registry](../../packages/agent/src/plugins/first-party-plugins.ts) for current opt-in plugins.              |
| [Grok Build architecture comparison](grok-build-architecture-comparison.md) | Reference                  | Comparison and follow-up ownership map ([#1078]). [#1079] and [#1080] remain open. [#1081] and [#1082] closed.                                                 |
| [Native SVG layout in Servo](servo-svg-layout.md)                           | Reference                  | Prior art and cost for SVG in Servo ([#1906]); the prototype it costed landed in [#1909]. Part of the dormant [Tauri + Servo](tauri-servo-migration.md) track. |
| [Risk classifier measurements](risk-classifier.md)                          | Reference (2026-12-01)     | [#4528] records measured prompt outcomes and specific release rules. Evaluate further changes against the held-out set.                                        |
| [Sandbox consent audit](sandbox-consent-audit-2026-11-05.md)                | Reference (2026-11-05)     | [#4159] covers background-task consent and explicit retry. Retain the audit as a dated decision record.                                                        |
| [Unowned capability gaps](unowned-capability-gaps.md)                       | Reference audit, dispersed | The 2026-08-07 audit led to eight document updates. [#1570], [#1571], [#1572] and the named profiles issue ([#1573]) have all closed.                          |
| [User control surface gaps](user-control-surface-gaps.md)                   | Reference (dated audit)    | R-08 shipped in [#1512]. Copse asks before quitting with active chats. See [mission control](mission-control.md) and the open issues for the remaining work.   |

[#264]: https://github.com/copse-dev/agent-pane/issues/264
[#415]: https://github.com/copse-dev/agent-pane/issues/415
[#438]: https://github.com/copse-dev/agent-pane/issues/438
[#557]: https://github.com/copse-dev/agent-pane/issues/557
[#558]: https://github.com/copse-dev/agent-pane/issues/558
[#561]: https://github.com/copse-dev/agent-pane/issues/561
[#566]: https://github.com/copse-dev/agent-pane/issues/566
[#567]: https://github.com/copse-dev/agent-pane/issues/567
[#611]: https://github.com/copse-dev/agent-pane/issues/611
[#623]: https://github.com/copse-dev/agent-pane/issues/623
[#635]: https://github.com/copse-dev/agent-pane/issues/635
[#638]: https://github.com/copse-dev/agent-pane/issues/638
[#639]: https://github.com/copse-dev/agent-pane/issues/639
[#645]: https://github.com/copse-dev/agent-pane/issues/645
[#647]: https://github.com/copse-dev/agent-pane/issues/647
[#656]: https://github.com/copse-dev/agent-pane/issues/656
[#658]: https://github.com/copse-dev/agent-pane/issues/658
[#659]: https://github.com/copse-dev/agent-pane/issues/659
[#700]: https://github.com/copse-dev/agent-pane/issues/700
[#744]: https://github.com/copse-dev/agent-pane/issues/744
[#745]: https://github.com/copse-dev/agent-pane/issues/745
[#750]: https://github.com/copse-dev/agent-pane/issues/750
[#752]: https://github.com/copse-dev/agent-pane/issues/752
[#753]: https://github.com/copse-dev/agent-pane/issues/753
[#754]: https://github.com/copse-dev/agent-pane/issues/754
[#771]: https://github.com/copse-dev/agent-pane/issues/771
[#802]: https://github.com/copse-dev/agent-pane/issues/802
[#869]: https://github.com/copse-dev/agent-pane/issues/869
[#870]: https://github.com/copse-dev/agent-pane/issues/870
[#876]: https://github.com/copse-dev/agent-pane/issues/876
[#900]: https://github.com/copse-dev/agent-pane/issues/900
[#918]: https://github.com/copse-dev/agent-pane/issues/918
[#920]: https://github.com/copse-dev/agent-pane/issues/920
[#942]: https://github.com/copse-dev/agent-pane/issues/942
[#960]: https://github.com/copse-dev/agent-pane/issues/960
[#969]: https://github.com/copse-dev/agent-pane/issues/969
[#972]: https://github.com/copse-dev/agent-pane/issues/972
[#980]: https://github.com/copse-dev/agent-pane/issues/980
[#986]: https://github.com/copse-dev/agent-pane/issues/986
[#989]: https://github.com/copse-dev/agent-pane/issues/989
[#994]: https://github.com/copse-dev/agent-pane/issues/994
[#998]: https://github.com/copse-dev/agent-pane/issues/998
[#1015]: https://github.com/copse-dev/agent-pane/issues/1015
[#1018]: https://github.com/copse-dev/agent-pane/issues/1018
[#1029]: https://github.com/copse-dev/agent-pane/issues/1029
[#1036]: https://github.com/copse-dev/agent-pane/issues/1036
[#1078]: https://github.com/copse-dev/agent-pane/issues/1078
[#1079]: https://github.com/copse-dev/agent-pane/issues/1079
[#1080]: https://github.com/copse-dev/agent-pane/issues/1080
[#1081]: https://github.com/copse-dev/agent-pane/issues/1081
[#1082]: https://github.com/copse-dev/agent-pane/issues/1082
[#1084]: https://github.com/copse-dev/agent-pane/issues/1084
[#1088]: https://github.com/copse-dev/agent-pane/issues/1088
[#1089]: https://github.com/copse-dev/agent-pane/issues/1089
[#1090]: https://github.com/copse-dev/agent-pane/issues/1090
[#1095]: https://github.com/copse-dev/agent-pane/issues/1095
[#1146]: https://github.com/copse-dev/agent-pane/issues/1146
[#1150]: https://github.com/copse-dev/agent-pane/issues/1150
[#1202]: https://github.com/copse-dev/agent-pane/issues/1202
[#1272]: https://github.com/copse-dev/agent-pane/issues/1272
[#1311]: https://github.com/copse-dev/agent-pane/issues/1311
[#1315]: https://github.com/copse-dev/agent-pane/issues/1315
[#1336]: https://github.com/copse-dev/agent-pane/issues/1336
[#1369]: https://github.com/copse-dev/agent-pane/issues/1369
[#1373]: https://github.com/copse-dev/agent-pane/issues/1373
[#1433]: https://github.com/copse-dev/agent-pane/issues/1433
[#1436]: https://github.com/copse-dev/agent-pane/issues/1436
[#1438]: https://github.com/copse-dev/agent-pane/issues/1438
[#1440]: https://github.com/copse-dev/agent-pane/issues/1440
[#1442]: https://github.com/copse-dev/agent-pane/issues/1442
[#1446]: https://github.com/copse-dev/agent-pane/issues/1446
[#1476]: https://github.com/copse-dev/agent-pane/issues/1476
[#1512]: https://github.com/copse-dev/agent-pane/pull/1512
[#1570]: https://github.com/copse-dev/agent-pane/issues/1570
[#1571]: https://github.com/copse-dev/agent-pane/issues/1571
[#1572]: https://github.com/copse-dev/agent-pane/issues/1572
[#1573]: https://github.com/copse-dev/agent-pane/issues/1573
[#1663]: https://github.com/copse-dev/agent-pane/issues/1663
[#1667]: https://github.com/copse-dev/agent-pane/issues/1667
[#1819]: https://github.com/copse-dev/agent-pane/issues/1819
[#1827]: https://github.com/copse-dev/agent-pane/issues/1827
[#1828]: https://github.com/copse-dev/agent-pane/issues/1828
[#1829]: https://github.com/copse-dev/agent-pane/issues/1829
[#1834]: https://github.com/copse-dev/agent-pane/issues/1834
[#1837]: https://github.com/copse-dev/agent-pane/issues/1837
[#1860]: https://github.com/copse-dev/agent-pane/issues/1860
[#1882]: https://github.com/copse-dev/agent-pane/issues/1882
[#1906]: https://github.com/copse-dev/agent-pane/issues/1906
[#1909]: https://github.com/copse-dev/agent-pane/issues/1909
[#2303]: https://github.com/copse-dev/agent-pane/issues/2303
[#2310]: https://github.com/copse-dev/agent-pane/issues/2310
[#2312]: https://github.com/copse-dev/agent-pane/issues/2312
[#2313]: https://github.com/copse-dev/agent-pane/issues/2313
[#2388]: https://github.com/copse-dev/agent-pane/issues/2388
[#2475]: https://github.com/copse-dev/agent-pane/issues/2475
[#2476]: https://github.com/copse-dev/agent-pane/issues/2476
[#2496]: https://github.com/copse-dev/agent-pane/issues/2496
[#2520]: https://github.com/copse-dev/agent-pane/issues/2520
[#2594]: https://github.com/copse-dev/agent-pane/issues/2594
[#2629]: https://github.com/copse-dev/agent-pane/issues/2629
[#2655]: https://github.com/copse-dev/agent-pane/issues/2655
[#2657]: https://github.com/copse-dev/agent-pane/issues/2657
[#2667]: https://github.com/copse-dev/agent-pane/issues/2667
[#2677]: https://github.com/copse-dev/agent-pane/issues/2677
[#2694]: https://github.com/copse-dev/agent-pane/issues/2694
[#2718]: https://github.com/copse-dev/agent-pane/issues/2718
[#2719]: https://github.com/copse-dev/agent-pane/issues/2719
[#2720]: https://github.com/copse-dev/agent-pane/issues/2720
[#2722]: https://github.com/copse-dev/agent-pane/issues/2722
[#2759]: https://github.com/copse-dev/agent-pane/issues/2759
[#2849]: https://github.com/copse-dev/agent-pane/issues/2849
[#2974]: https://github.com/copse-dev/agent-pane/issues/2974
[#2975]: https://github.com/copse-dev/agent-pane/issues/2975
[#3071]: https://github.com/copse-dev/agent-pane/issues/3071
[#3072]: https://github.com/copse-dev/agent-pane/issues/3072
[#3103]: https://github.com/copse-dev/agent-pane/pull/3103
[#3238]: https://github.com/copse-dev/agent-pane/issues/3238
[#3241]: https://github.com/copse-dev/agent-pane/issues/3241
[#3277]: https://github.com/copse-dev/agent-pane/issues/3277
[#3279]: https://github.com/copse-dev/agent-pane/issues/3279
[#3280]: https://github.com/copse-dev/agent-pane/issues/3280
[#3314]: https://github.com/copse-dev/agent-pane/issues/3314
[#3323]: https://github.com/copse-dev/agent-pane/issues/3323
[#3377]: https://github.com/copse-dev/agent-pane/issues/3377
[#3415]: https://github.com/copse-dev/agent-pane/issues/3415
[#3455]: https://github.com/copse-dev/agent-pane/issues/3455
[#3568]: https://github.com/copse-dev/agent-pane/issues/3568
[#3584]: https://github.com/copse-dev/agent-pane/issues/3584
[#3588]: https://github.com/copse-dev/agent-pane/issues/3588
[#3594]: https://github.com/copse-dev/agent-pane/issues/3594
[#3604]: https://github.com/copse-dev/agent-pane/issues/3604
[#3747]: https://github.com/copse-dev/agent-pane/issues/3747
[#3770]: https://github.com/copse-dev/agent-pane/issues/3770
[#3783]: https://github.com/copse-dev/agent-pane/issues/3783
[#3806]: https://github.com/copse-dev/agent-pane/issues/3806
[#3813]: https://github.com/copse-dev/agent-pane/issues/3813
[#3814]: https://github.com/copse-dev/agent-pane/issues/3814
[#3815]: https://github.com/copse-dev/agent-pane/issues/3815
[#3830]: https://github.com/copse-dev/agent-pane/issues/3830
[#3847]: https://github.com/copse-dev/agent-pane/issues/3847
[#3871]: https://github.com/copse-dev/agent-pane/issues/3871
[#3877]: https://github.com/copse-dev/agent-pane/issues/3877
[#3888]: https://github.com/copse-dev/agent-pane/issues/3888
[#3895]: https://github.com/copse-dev/agent-pane/issues/3895
[#3897]: https://github.com/copse-dev/agent-pane/issues/3897
[#3900]: https://github.com/copse-dev/agent-pane/issues/3900
[#3915]: https://github.com/copse-dev/agent-pane/issues/3915
[#3926]: https://github.com/copse-dev/agent-pane/issues/3926
[#3944]: https://github.com/copse-dev/agent-pane/issues/3944
[#3950]: https://github.com/copse-dev/agent-pane/issues/3950
[#3967]: https://github.com/copse-dev/agent-pane/issues/3967
[#3989]: https://github.com/copse-dev/agent-pane/pull/3989
[#4001]: https://github.com/copse-dev/agent-pane/issues/4001
[#4003]: https://github.com/copse-dev/agent-pane/issues/4003
[#4004]: https://github.com/copse-dev/agent-pane/issues/4004
[#4005]: https://github.com/copse-dev/agent-pane/issues/4005
[#4016]: https://github.com/copse-dev/agent-pane/pull/4016
[#4030]: https://github.com/copse-dev/agent-pane/pull/4030
[#4052]: https://github.com/copse-dev/agent-pane/pull/4052
[#4058]: https://github.com/copse-dev/agent-pane/pull/4058
[#4081]: https://github.com/copse-dev/agent-pane/pull/4081
[#4082]: https://github.com/copse-dev/agent-pane/pull/4082
[#4106]: https://github.com/copse-dev/agent-pane/issues/4106
[#4118]: https://github.com/copse-dev/agent-pane/pull/4118
[#4127]: https://github.com/copse-dev/agent-pane/pull/4127
[#4159]: https://github.com/copse-dev/agent-pane/pull/4159
[#4161]: https://github.com/copse-dev/agent-pane/pull/4161
[#4185]: https://github.com/copse-dev/agent-pane/pull/4185
[#4187]: https://github.com/copse-dev/agent-pane/pull/4187
[#4188]: https://github.com/copse-dev/agent-pane/pull/4188
[#4189]: https://github.com/copse-dev/agent-pane/pull/4189
[#4210]: https://github.com/copse-dev/agent-pane/pull/4210
[#4300]: https://github.com/copse-dev/agent-pane/pull/4300
[#4328]: https://github.com/copse-dev/agent-pane/pull/4328
[#4376]: https://github.com/copse-dev/agent-pane/issues/4376
[#4379]: https://github.com/copse-dev/agent-pane/pull/4379
[#4380]: https://github.com/copse-dev/agent-pane/pull/4380
[#4412]: https://github.com/copse-dev/agent-pane/pull/4412
[#4419]: https://github.com/copse-dev/agent-pane/pull/4419
[#4489]: https://github.com/copse-dev/agent-pane/pull/4489
[#4491]: https://github.com/copse-dev/agent-pane/pull/4491
[#4492]: https://github.com/copse-dev/agent-pane/pull/4492
[#4496]: https://github.com/copse-dev/agent-pane/pull/4496
[#4497]: https://github.com/copse-dev/agent-pane/pull/4497
[#4528]: https://github.com/copse-dev/agent-pane/pull/4528
[#4594]: https://github.com/copse-dev/agent-pane/pull/4594
[#4612]: https://github.com/copse-dev/agent-pane/pull/4612
[#4614]: https://github.com/copse-dev/agent-pane/pull/4614
[#4615]: https://github.com/copse-dev/agent-pane/pull/4615
[#4656]: https://github.com/copse-dev/agent-pane/pull/4656
[#4664]: https://github.com/copse-dev/agent-pane/pull/4664
[#4673]: https://github.com/copse-dev/agent-pane/pull/4673
[#4679]: https://github.com/copse-dev/agent-pane/pull/4679
[#4681]: https://github.com/copse-dev/agent-pane/pull/4681
[#4686]: https://github.com/copse-dev/agent-pane/pull/4686
[#4691]: https://github.com/copse-dev/agent-pane/pull/4691
[#4692]: https://github.com/copse-dev/agent-pane/pull/4692
[#4721]: https://github.com/copse-dev/agent-pane/pull/4721
[#4735]: https://github.com/copse-dev/agent-pane/pull/4735
[#4805]: https://github.com/copse-dev/agent-pane/pull/4805
[#4806]: https://github.com/copse-dev/agent-pane/pull/4806
