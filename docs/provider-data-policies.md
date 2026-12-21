# Provider data retention and training policies

Copse sends prompts, conversation context, tool results, and file contents to
whichever model provider the user selects
([privacy-data-flow.md](privacy-data-flow.md)). What happens to that data next
is governed by each provider's own policy. This document records what each
supported provider retains and whether it trains on API inputs **by default**,
the request-level protections Copse enables, and how the in-app metadata is
maintained.

The machine-readable version of this table lives in
[`packages/llm/data/provider-metadata.json`](../packages/llm/data/provider-metadata.json),
alongside the built-in OpenAI-compatible provider presets, and drives the
privacy badges in Settings → Providers and the annotations in the model picker.
`packages/llm/src/data-policies.ts` consumes it and owns only the resolution
rules (slug, then API hostname). See
[Editing the catalog](#editing-the-catalog) below.

Last verified: **2026-07-19** (each claim against the provider's own
documentation; see sources).

## What Copse sends by default

- **OpenRouter — privacy routing on by default, on two independent axes**
  (retention and training are separate policy dimensions in OpenRouter's
  routing, controlled by two toggles in Settings → Providers → OpenRouter):
  - `provider: { zdr: true }` (`openRouterZdrOnly`, default ON) restricts
    routing to zero-data-retention endpoints. While on, the model picker only
    lists models with a ZDR endpoint (from OpenRouter's auto-updated
    `/endpoints/zdr` feed; the picker filter fails open, request-level
    enforcement does not), and a model with no compliant endpoint fails with
    a deterministic routing error — surfaced immediately (not retried) with a
    pointer to these toggles.
  - `data_collection: "deny"` (`openRouterAllowTraining`, default OFF)
    excludes providers that store or train on inputs. It stays active even
    when the ZDR toggle is turned off, so relaxing retention (to reach
    retained-but-not-trained endpoints) never silently re-admits trainers;
    only the explicit allow-training opt-in drops it (needed for most
    `:free` models).

  OpenRouter itself stores no prompts unless logging is explicitly opted
  into. The per-request `zdr` parameter ORs with any account-level ZDR
  settings, so Copse's default achieves maximum enforcement without
  dashboard configuration.

- **OpenAI — `store: false` on ordinary direct requests.** OpenAI stores Chat
  Completions/Responses output for 30 days by default on new accounts
  ("application state"); Copse opts ordinary requests out. This does not affect
  OpenAI's separate abuse-monitoring retention (below).
  The **Run persistently** clock demo explicitly enables storage for polling and
  cancellation. It sends a fixed UTC time question and the hosted clock tool.
  Copse saves the latest response ID, deadline, status, answer, error detail and
  reported token counts locally in `persistent-clock.json`.

## Per-provider defaults

"Trains by default" means inputs/outputs may be used to train or improve
models under the tier Copse's preset advertises, before any opt-out.

| Provider (slug)                     | Retains prompts by default             | Trains by default                   | Stricter option                                                                         |
| ----------------------------------- | -------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------- |
| Anthropic (`anthropic`)             | ~30 days                               | No                                  | ZDR via enterprise/sales arrangement                                                    |
| OpenAI (`openai`)                   | ≤30 days (abuse monitoring)            | No                                  | ZDR / modified abuse monitoring, OpenAI approval required                               |
| OpenRouter (`openrouter`)           | No (with Copse's default ZDR routing)  | No (with `data_collection: "deny"`) | Already default; account-level ZDR toggles at openrouter.ai/settings/privacy            |
| Mistral (`mistral`)                 | 30 rolling days                        | **Yes** on Free/Pro plans (opt-out) | Opt out in Admin Console → Privacy; ZDR is Scale-plan only                              |
| Google Gemini (`gemini`)            | Yes (55 days on paid tier)             | **Yes** on the free tier            | Paid tier stops product-improvement use; per-project ZDR program by request             |
| DeepSeek (`deepseek`)               | Yes — indefinitely, stored in the PRC  | **Yes** (service improvement)       | Opt-out by request (privacy@deepseek.com); no documented ZDR                            |
| Hugging Face router (`huggingface`) | HF: no bodies (30-day debug logs only) | **Partner-dependent**               | None — HF explicitly delegates to each routed partner's policy                          |
| Perplexity Agent API (`perplexity`) | **Unclear for Agent API**              | **Unclear for Agent API**           | General API FAQ says no query retention/training; dedicated ZDR page names Sonar only   |
| Together AI (`together`)            | No (org privacy setting)               | No (opt-in)                         | Confirm org setting answers "No" to storing prompts                                     |
| Groq (`groq`)                       | Yes (≤30-day troubleshooting logs)     | No                                  | Console Data Controls → Zero Data Retention toggle                                      |
| Fireworks AI (`fireworks`)          | No (volatile memory only)              | No (opt-in)                         | ZDR is the default                                                                      |
| xAI (custom prefill)                | 30 days, encrypted                     | No                                  | Team Settings → Zero Data Retention (responses carry an `x-zero-data-retention` header) |
| Local (LM Studio, Ollama, …)        | n/a — data stays on the machine        | n/a                                 | n/a                                                                                     |

Notes:

- **Hugging Face** is the least determinate provider: HF states it does not
  store request/response bodies and keeps only ~30-day debug logs, but the
  router fans requests out to third-party partners (Together, Fireworks,
  Novita, SambaNova, …) that each apply their **own** data policy, and HF makes
  no ZDR guarantee on their behalf. Copse pins each HF model to a specific
  partner (`org/model:provider`), so the responsible party is at least visible
  in the model id.
- **Perplexity Agent API** is intentionally marked unknown rather than ZDR.
  Perplexity's FAQ says API query data is not retained or trained on, but its
  dedicated zero-retention documentation explicitly scopes the promise to the
  Sonar API. Until Perplexity names Agent API or third-party routed models in
  that guarantee, Copse does not show a zero-retention badge for this preset.
- **Anthropic ZDR caveat**: under a strict Anthropic ZDR arrangement, models
  that require 30-day retention are unavailable; that trade-off is between the
  customer and Anthropic, not something Copse configures.
- An unrecognized provider (user-added custom endpoint) gets a "Data policy
  unknown" badge — unknown is surfaced, never treated as safe.

## Keeping this data fresh

There is no single maintained registry of AI-provider retention policies.
What exists:

- **OpenRouter's public feeds** (the only live machine-readable source found):
  - `GET https://openrouter.ai/api/v1/endpoints/zdr` — the authoritative,
    automatically updated list of zero-data-retention endpoints.
  - `GET https://openrouter.ai/api/v1/providers` — per-provider
    privacy-policy/ToS URLs and locations (no structured retention flags).
  - `GET https://openrouter.ai/api/frontend/v1/all-providers` — undocumented
    but the source of OpenRouter's own provider-retention table; exposes
    `dataPolicy: { training, retainsPrompts, retentionDays, … }` per provider.
    Unversioned; treat as best-effort.
- **LiteLLM / models.dev** carry pricing/capability data only — no retention
  fields — so the existing model-catalog sync cannot supply this.

Because the first-party providers (Anthropic, OpenAI, Google, Mistral,
DeepSeek, Hugging Face) publish policy changes in prose, the catalog is
hand-maintained against primary sources, with its `lastVerified` field (exported
as `DATA_POLICIES_LAST_VERIFIED`) recording the audit date. Re-verify it on the
same cadence as the model-catalog sync (see
`.github/workflows/sync-model-catalog.yml`) or when adding a provider. If
automated drift-detection is added later, the right shape is the existing
sync-script pattern: fetch OpenRouter's feeds, diff against the table, and
open a PR for human review — not silent auto-merge, since a wrong "safe" label
is worse than a stale one.

## Editing the catalog

Both the provider presets and the policy table live in one JSON file, so adding
a provider or correcting a policy is a data edit rather than a code change:

1. Edit [`packages/llm/data/provider-metadata.json`](../packages/llm/data/provider-metadata.json).
   A `comment` field on any entry is prose for the next person to read the
   catalog — it is validated but never shipped as data, so use it for the "why"
   the way the hand-written table used to.
2. Run `pnpm run check` (per AGENTS.md). There is no generated mirror of the
   catalog and nothing to regenerate; a preset change is visible in Settings →
   Providers, so include the visual evidence AGENTS.md asks for.

[`packages/llm/src/provider-metadata.ts`](../packages/llm/src/provider-metadata.ts)
imports the JSON directly and validates it with zod at load, so the catalog is
both the source of truth and the only copy. A malformed edit fails at import —
which means it fails the unit suite long before it could reach a user. The
schema is strict: an unrecognized key is an error rather than a silently
ignored one.

`provider-metadata.test.ts` then covers what a schema cannot express — unique
ids, slugs and hosts, and the safety floor for a hosted endpoint: it must use
`https` and must have a data policy, since without one Settings would quietly
read "Data policy unknown".

Three things deliberately stay in TypeScript rather than moving into the JSON:

- **`local`, `prefix`, `builtin`** — derived in `extra-providers.ts`. `local` in
  particular is computed from the base URL, so no catalog edit can mark a remote
  endpoint local and skip the "data leaves this machine" treatment.
- **Wire dialect handling** — `apiStyle` selects between the Chat Completions
  and Responses paths in `create-provider.ts`, but the paths themselves are
  code. A provider whose quirks need new handling is not a pure data addition.
- **The provider-host allowlist** (`provider-host-policy.ts`) and the
  OpenRouter policy variants (`openRouterDataPolicy`), which depend on Copse's
  own routing settings rather than on a provider fact.

One caution before this catalog ever becomes a shared registry or fetched
feed: preset base URLs feed `builtinProviderHosts()` (provider-host-policy.ts),
the set of hosts API keys may reach **without** a user approval prompt. The
catalog is therefore part of the credential-egress trust base — it must stay
compiled into the bundle and code-reviewed. A remotely-synced catalog would
have to keep the host allowlist derivation pointed at the reviewed, vendored
copy, never at fetched data.

## Sources

- OpenRouter ZDR & provider routing: <https://openrouter.ai/docs/guides/features/zdr>,
  <https://openrouter.ai/docs/guides/routing/provider-selection>
- Hugging Face Inference Providers security: <https://huggingface.co/docs/inference-providers/security>
- Anthropic API data retention: <https://platform.claude.com/docs/en/manage-claude/api-and-data-retention>
- OpenAI data controls: <https://platform.openai.com/docs/guides/your-data>,
  <https://openai.com/enterprise-privacy/>
- Google Gemini API terms & ZDR: <https://ai.google.dev/gemini-api/terms>,
  <https://ai.google.dev/gemini-api/docs/zdr>
- Mistral privacy & ZDR: <https://help.mistral.ai/en/articles/455207-can-i-opt-out-of-my-input-or-output-data-being-used-for-training>,
  <https://help.mistral.ai/en/articles/347612-can-i-activate-zero-data-retention-zdr>
- DeepSeek privacy policy: <https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html>
- Perplexity API FAQ and privacy page: <https://docs.perplexity.ai/docs/resources/faq>,
  <https://docs.perplexity.ai/docs/resources/privacy-security>
- Together AI: <https://docs.together.ai/docs/privacy-and-security>
- Groq: <https://console.groq.com/docs/your-data>
- Fireworks AI: <https://docs.fireworks.ai/guides/security_compliance/data_handling>
- xAI: <https://docs.x.ai/developers/faq/security>
- Ollama FAQ (local): <https://docs.ollama.com/faq>

## Agents on this device

ACP model choices now carry **ZDR not verified**, including the selected route,
agent default, advertised choices, and saved choices that are no longer listed.
Settings shows the same qualification before adding an agent and in its editor.
The process location, model name, provider API badge, environment variables, and
successful capability probe do not establish the agent's active account or a
zero-retention agreement. Copse does not forward its direct OpenRouter privacy
routing controls through an arbitrary agent process.

Evidence checked **2026-10-04**:

- [Claude Code's official README](https://github.com/anthropics/claude-code/blob/2bfb629dfaff0c8318047a4beb93cf1dc5b58b18/README.md#data-collection-usage-and-retention)
  documents collection of feedback, associated conversation data, and limited
  retention periods; this is not an unconditional ZDR guarantee.
- [Gemini CLI's official privacy notice](https://github.com/google-gemini/gemini-cli/blob/fb972b2f87fe7d5b06d37eac711490162d98de2c/docs/resources/tos-privacy.md)
  distinguishes Google account, unpaid/paid Gemini API, and Vertex AI terms.
- [Qwen Code's official privacy notice](https://github.com/QwenLM/qwen-code/blob/6136786c0cbdfc9376243e3c524b22c6d374df47/docs/users/support/tos-privacy.md)
  distinguishes Qwen OAuth, Alibaba Coding Plan, provider API keys, and Vertex AI.
  Retention and training follow the chosen service; telemetry opt-out does not
  change that service's handling of prompts.
- ACP v1's [protocol schema](https://github.com/agentclientprotocol/agent-client-protocol/blob/main/schema/v1/schema.json)
  does not establish the active account's retention agreement. Copse's cached
  model choices do not include verified account-level privacy evidence. Vendor
  extensions alone are not audited promises.

No ACP route currently earns a positive ZDR badge. The annotation describes the
absence of verified route evidence; it does not assert that every agent retains
prompts. A future positive annotation needs evidence for the actual account,
upstream endpoint, enabled controls, and agent telemetry, with a primary source
and tests for loss of that evidence.
