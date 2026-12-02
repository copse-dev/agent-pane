import type { ChatGptPlanStatus } from './types/chatgpt-plan.ts'
import type { Project, Thread } from './types/index.ts'
import type { AppleProjectState } from './types/apple-development.ts'
import type { AcpAgentConfig } from './types/acp.ts'
import type { PluginInstallReview } from './types/plugin-installs.ts'
import type { McpServerStatus } from './types/mcp.ts'
import type { DemoTrace } from './demo-traces.ts'
import type { FollowUpSuggestion } from './follow-ups/types.ts'
import type { ToolPermissionCatalog } from './types/tool-permissions.ts'
import type { GhPrDetails } from './types/git.ts'
import type { ContextPermissionSnapshot } from './types/context-permissions.ts'
import type { GuardedYoloPhase } from './types/guarded-yolo.ts'
import type { DecisionEvent } from './threads/decision-log.ts'
import { LANDING_TRACE } from './demo-traces/landing.ts'
import { SITE_TOUR_SCENARIOS } from './demo-site-tour.ts'
import { CONCISE_SCREENSHOT, CONCISE_STATE_SCENARIOS } from './demo-concise-states.ts'
import { BRIDGED_TOOL_SCENARIOS } from './demo-bridged-tools.ts'
import {
  browserApprovalDetails,
  desktopAppApproval,
  gitPushApproval,
  projectPortBindingApproval,
  providerApprovalDetails,
  webApprovalDetails,
  threadAccessApproval,
} from './approval-copy.ts'
import { KEEP_FOR_PROJECT_READ_FOOTER, keepForProjectReadLabel } from './sandbox-read-access.ts'

const FIXED_TIME = Date.UTC(2026, 6, 17, 9, 0, 0)
const SIDE_CHATS_MAIN_ID = '7b3e9a10-5c2d-4f6e-8a41-0d9c2b7e5f13'
const SIDE_CHATS_OTHER_ID = '3c1f0a52-8b3e-4d7a-9f10-2a6b7c8d9e01'
const FOOTER_INPUT_TOKENS = 50_000
const FOOTER_OUTPUT_TOKENS = 1_800
const MOBILE_COMPANION_DEMO_URL = 'https://192.168.1.42:42773'
// Pre-rendered rather than generated, so the demo bundle never needs the
// `qrcode` package: this is fixture data for its
// `QRCode.toString(url, { type: 'svg', margin: 1 })` output on the URL above.
const MOBILE_COMPANION_DEMO_QR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 27 27" shape-rendering="crispEdges"><path fill="#ffffff" d="M0 0h27v27H0z"/><path stroke="#000000" d="M1 1.5h7m3 0h3m1 0h1m3 0h7M1 2.5h1m5 0h1m3 0h1m1 0h1m2 0h1m2 0h1m5 0h1M1 3.5h1m1 0h3m1 0h1m1 0h1m3 0h2m1 0h2m1 0h1m1 0h3m1 0h1M1 4.5h1m1 0h3m1 0h1m1 0h2m2 0h2m1 0h1m2 0h1m1 0h3m1 0h1M1 5.5h1m1 0h3m1 0h1m1 0h1m5 0h2m2 0h1m1 0h3m1 0h1M1 6.5h1m5 0h1m1 0h2m2 0h3m1 0h1m1 0h1m5 0h1M1 7.5h7m1 0h1m1 0h1m1 0h1m1 0h1m1 0h7M9 8.5h3m4 0h1M1 9.5h1m1 0h5m2 0h2m1 0h2m2 0h1m1 0h5M2 10.5h2m1 0h1m2 0h1m1 0h1m1 0h3m1 0h2m1 0h1m4 0h1M1 11.5h2m3 0h2m1 0h1m1 0h2m4 0h3m1 0h2m1 0h2M3 12.5h1m2 0h1m1 0h1m1 0h1m1 0h1m4 0h1m7 0h1M3 13.5h1m2 0h5m1 0h1m2 0h2m1 0h4m1 0h3M1 14.5h2m1 0h2m3 0h2m2 0h1m2 0h7m1 0h1M1 15.5h1m1 0h1m1 0h5m1 0h1m6 0h1m1 0h3m1 0h2M1 16.5h1m2 0h2m4 0h2m1 0h3m1 0h2m1 0h1m4 0h1M1 17.5h1m1 0h2m2 0h2m1 0h2m1 0h1m3 0h5m1 0h1M9 18.5h1m1 0h1m4 0h2m3 0h2M1 19.5h7m3 0h3m3 0h1m1 0h1m1 0h1m1 0h3M1 20.5h1m5 0h1m1 0h1m2 0h1m4 0h1m3 0h2m1 0h2M1 21.5h1m1 0h3m1 0h1m1 0h4m3 0h10M1 22.5h1m1 0h3m1 0h1m1 0h1m1 0h1m1 0h2m6 0h2m2 0h1M1 23.5h1m1 0h3m1 0h1m1 0h1m4 0h3m1 0h1m1 0h3m2 0h1M1 24.5h1m5 0h1m5 0h2m4 0h5m1 0h1M1 25.5h7m1 0h1m1 0h1m1 0h1m1 0h11"/></svg>'

const DEMO_CODEX_ACP_AGENT = {
  id: 'codex-acp',
  title: 'Codex',
  command: 'codex-acp',
  args: [],
  enabled: true,
} satisfies AcpAgentConfig

export interface DemoScenario {
  id: string
  label: string
  chatGptPlan?: ChatGptPlanStatus
  /**
   * Makes "Refresh connection" fail: the refresh rejects with `error`, as the
   * IPC bridge delivers it, and later status reads return `status`.
   */
  chatGptPlanRefreshFailure?: { error: string; status: ChatGptPlanStatus }
  project: Project
  threads: Thread[]
  /**
   * Further projects in the sidebar, each with its own threads. The scenario's
   * `project` stays the one that opens; these are the ones never opened this
   * session, so a spec can see what the sidebar lists for them.
   */
  otherProjects?: ReadonlyArray<{ project: Project; threads: Thread[] }>
  settings: Readonly<Record<string, unknown>>
  contextPermissions?: ContextPermissionSnapshot
  guardedYoloPhase?: GuardedYoloPhase
  decisions?: DecisionEvent[]
  /** Optional read-only PR showcase data for the browser demo's PR panel. */
  pullRequests?: GhPrDetails[]
  /**
   * A recorded turn the demo can replay when its prompt is submitted. Scenarios
   * without one are static fixtures for visual tests; a scenario with one is a
   * walkthrough — the composer types the prompt and the answer streams back
   * through the ordinary chunk path.
   */
  trace?: DemoTrace
  /**
   * Queue replayed edits without forcing Changes open on every write. Visitors
   * can still open Changes and inspect the complete diffs after the turn.
   */
  deferProposedDiffPreview?: boolean
  /**
   * Published directory containing the files produced by the trace. The static
   * Browser panel prefers this checked-in copy, while the replayed writes still
   * drive Changes and provide a fallback for older builds.
   */
  staticSite?: string
  /**
   * After a walkthrough finishes, follow its final browser link and expand the
   * loaded preview in place. This is the static demo equivalent of a visitor
   * clicking the URL and then the pane's Expand control.
   */
  revealFinalPreview?: boolean
  /**
   * Never answer transcript hydration (`threads:load-messages`), freezing an
   * unhydrated thread in its mid-switch state. The conversation's hydration
   * notice is only ever on screen for the moment a transcript takes to read;
   * this holds that moment open so the visual spec can assert and capture it.
   */
  holdThreadHydration?: boolean
  /**
   * Reject transcript hydration (`threads:load-messages`), leaving an
   * unhydrated thread in its failed state: the conversation must own up with
   * a failure line — and keep the live activity row — instead of a
   * "Loading…" notice that never finishes.
   */
  failThreadHydration?: boolean
  /**
   * Hand side chats back from `threads:load-project` as metadata only, the way an
   * app restart does, so their transcripts must be read from "disk" (the scenario's
   * threads) before the Side chat panel can show them.
   */
  deferSideChatTranscripts?: boolean
  /**
   * Answer `vnc:discover` with these ports instead of scanning a host the browser
   * demo does not have. The discovered-port list only renders when a machine
   * exposes more than one port, and the first is selected on arrival — which is
   * the only way to reach `.vnc-discovered-port.selected` deterministically.
   */
  vncDiscoveredPorts?: readonly number[]
  /**
   * A login the browser demo's credential store already holds for every
   * desktop target. The demo has no OS keychain, so this is what reaches the
   * selected device's "Signed in as …" details and its forget action.
   */
  vncSavedLogin?: { readonly username: string }
  /**
   * Mobile Companion already enabled and serving at `url`, so Settings >
   * Experimental shows the live connection text and pairing QR without the
   * browser demo running a real local server. `qrSvg` stands in for what the
   * main process would generate server-side (via `qrcode`) from that same URL.
   */
  mobileCompanion?: { readonly url: string; readonly qrSvg: string }
  /**
   * A container run already attached to the first thread, so the composer
   * banner and the run dialog's status face render without Docker.
   */
  containerRun?: import('./types/container-run.ts').ContainerRunProgress
  /** Seed host approvals so browser geometry specs can inspect the real dialog. */
  approvalRequests?: readonly {
    id: string
    threadId?: string
    title: string
    body: string
    bodyMarkdown?: string
    bodyAdvice?: string
    bodyFooter?: string
    type: string
    allowRemember?: boolean
    rememberLabel?: string
    rememberDefault?: boolean
    rememberSubject?: string
    approveLabel?: string
    collapseDetails?: boolean
    approveOnceLabel?: string
    allowTurnTreeLease?: boolean
    turnTreeLeaseLabel?: string
    turnTreeLeaseDefault?: boolean
    turnTreeLeaseSubject?: string
  }[]
  /** Seed `ask_user` questions so a browser spec can answer them from the Activity view. */
  askUserRequests?: readonly {
    id: string
    /** The thread the question belongs to, as on a real ask-user event. */
    threadId?: string
    presentation?: import('./types/ask-user.ts').AskUserActionsPresentation
    questions: readonly { question: string; options?: readonly string[] }[]
  }[]
  /** Browser-hosted state for the first-party Apple Development panel. */
  appleDevelopmentState?: AppleProjectState
  /** Seed auto-update prompts so a browser spec can inspect the real dialog. */
  updatePromptRequests?: readonly {
    id: string
    message: string
    detail?: string
    changelog?: readonly { version: string; notes: string }[]
    changelogUrl?: string
    buttons: readonly string[]
    defaultIndex?: number
    cancelIndex?: number
  }[]
  /**
   * Answer `plugins:prepare-install` with this review. The browser demo cannot
   * download a package, so this is what reaches the real install review dialog.
   */
  pluginInstallReview?: PluginInstallReview
  /**
   * MCP servers the demo reports as configured, with the per-tool permission
   * catalog Settings → Permissions lists for them. Scenarios without one show
   * the default mail-server fixture.
   */
  mcpServers?: readonly McpServerStatus[]
  toolPermissions?: ToolPermissionCatalog
  /**
   * What the follow-up model offers once the active thread's last turn ends.
   * The demo has no model to ask, so without this no bubbles appear.
   */
  followUps?: readonly FollowUpSuggestion[]
  /** The description the demo proposes when a visitor opens Create PR. */
  prBody?: string
  /** Uncommitted line counts the demo's working tree reports for the Changes chip. */
  changeStats?: { readonly additions: number; readonly deletions: number }
  /** Unlanded work per thread id, for the sidebar's "changes" glyph. */
  threadChanges?: Readonly<Record<string, { readonly dirty: boolean; readonly unpushed?: number }>>
}

export const FOOTER_COMPACT_EXPECTATIONS = {
  tokenLabel: `${((FOOTER_INPUT_TOKENS + FOOTER_OUTPUT_TOKENS) / 1000).toFixed(1)}k tokens`,
} as const

/** Prompt a walkthrough submits: exactly the user text captured in its source trace. */
export function demoScenarioPrompt(scenario: DemoScenario): string {
  return scenario.trace?.prompt ?? ''
}

const markdownContent = [
  '### ⚠️ Known Failures',
  '',
  '**Unit tests (2 failures):**',
  '- `terminal-service` — 2 subtests fail with posix spawnp failed',
  '',
  '**E2E tests (all 10 fail):**',
  '- Every e2e test fails with listen EPERM: operation not permitted 0.0.0.0',
  '',
  '### 📦 Architecture Highlights',
  '- Electron app — AI coding assistant with tool-executing agents',
  '- No backend — Direct LLM provider calls (Anthropic, OpenAI, LM Studio)',
  '- Mock LLM — `COPSE-PANEL-MOCK-LLM=1` enables full e2e testing without API keys',
  '- MCP host — Per-server enable toggles in Settings',
  '- Persistence — filesystem-native threads and project settings',
].join('\n')

// A fenced JSON block is the shape issue #2486 reported: highlight.js tags object
// keys `.hljs-attr` and their values `.hljs-string`, which the vendored Dark+
// palette painted light blue and salmon onto a near-white light-theme surface.
// Comments and numbers come along because they are the other three token classes
// the palette colours, so one block exercises the whole thing.
const syntaxContrastContent = [
  'Here is the resolved model configuration:',
  '',
  '```json',
  '{',
  '  "model": "claude-opus-4",',
  '  "temperature": 0.2,',
  '  "maxTokens": 8192,',
  '  "stream": true',
  '}',
  '```',
  '',
  'and the loop that reads it:',
  '',
  '```ts',
  '// Resolve the model for this turn.',
  'function resolveModel(settings: Settings): string {',
  "  return settings.model ?? 'claude-opus-4'",
  '}',
  '```',
].join('\n')

const project = (id: string, name = 'copse-demo', path = '/demo/copse'): Project => ({
  id,
  path,
  name,
})

const semanticSearchSummary = [
  'Here is the complete summary of how semantic search is classified, routed, and executed:',
  '',
  '---',
  '',
  "## Search Routing Summary ('search-routing.ts')",
  '',
  "### 1. Classification ('classifySearchQuery')",
  '',
  '**File:** `src/main/services/search-routing.ts`',
  '',
  'The router picks semantic vs grep based on query shape.',
  '',
  '- **Semantic path** — embedding search via `search_codebase`',
  '- **Grep path** — ripgrep via `grep_search`',
  '',
  '### 2. Execution',
  '',
  'Let me find where this classification function is called.',
  '',
  '- Read `search-routing.ts`',
  '- Search for `classifySearchQuery`',
].join('\n')

// Authored layout fixture, not a recorded claim about work performed.
const readingLayoutContent = [
  'A response should be comfortable to read from the first streamed sentence through the final answer. The prose stays within a readable measure while the surrounding chat can still hold wider tool output.',
  '',
  'This second paragraph checks the separation between ideas. Short answers should keep their natural height, and longer explanations should wrap without pushing the chat pane sideways.',
  '',
  '## What changed',
  '',
  '- **A readable column:** keeps long lines from crossing the entire window.',
  '- Paragraphs and sections have enough separation to scan.',
  '  - Nested details retain their indentation.',
  '  - A second nested item checks the list rhythm.',
  '- Pending markdown uses the same text size as the completed answer.',
  '- A [**bold link**](https://example.com) keeps the link colour.',
  '',
  '### Review the details',
  '',
  'Inline paths such as `src/renderer/styles/global/conversation.css` remain selectable. A long command below scrolls within its code block.',
  '',
  '```sh',
  'pnpm run test:demo --spec tests/demo/chat-reading-layout.demo.ts --spec tests/demo/markdown-list-indent.demo.ts --spec tests/demo/chat-layout-styling.demo.ts',
  '```',
  '',
  '| Surface | Expected behavior |',
  '| --- | --- |',
  '| Prose | Wrap to the available reading width |',
  '| Code | Scroll inside the fenced block |',
  '| Tool output | Keep the existing trace typography |',
  '',
  '> A quote remains part of the response and keeps its own visual treatment.',
  '',
  '## Limits',
  '',
  'This is a deterministic layout fixture. It does not claim that an agent inspected files or ran these checks.',
].join('\n')

const READING_LAYOUT_TRACE: DemoTrace = {
  id: 'chat-reading-layout',
  label: 'Reading layout with a tool and streamed markdown',
  prompt: 'Show the reading layout with a streamed response.',
  steps: [
    { chunk: { type: 'text', text: 'I will inspect the sample before explaining it.\n\n' } },
    {
      chunk: {
        type: 'tool_call',
        toolCall: { id: 'reading-layout-read', name: 'read_file', args: { path: 'sample.ts' } },
      },
      delayMs: 800,
    },
    {
      chunk: {
        type: 'tool_result',
        toolCallId: 'reading-layout-read',
        result: 'export const sample = true',
        isError: false,
      },
      delayMs: 800,
    },
    { chunk: { type: 'text', text: readingLayoutContent } },
    { chunk: { type: 'done', stopReason: 'end_turn' } },
  ],
}

const PROPOSED_INDEX_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '  <head>',
  '    <meta charset="utf-8" />',
  '    <title>Sample</title>',
  '    <link rel="stylesheet" href="styles.css" />',
  '  </head>',
  '  <body>',
  '    <h1>Hello</h1>',
  '  </body>',
  '</html>',
  '',
].join('\n')

const PROPOSED_STYLES_CSS = ['h1 {', '  font-family: system-ui, sans-serif;', '}', ''].join('\n')

/**
 * A turn that writes two new files. Hand-written: its job is to put the Changes
 * panel into its proposed-diff state for visual review, not to reproduce a run.
 */
const PROPOSED_DIFF_TRACE: DemoTrace = {
  id: 'proposed-diff',
  label: 'Proposed edits',
  prompt: 'add a starter page and stylesheet',
  steps: [
    {
      chunk: {
        type: 'text',
        text: 'Adding a minimal page and the stylesheet it links to.',
      },
    },
    {
      chunk: {
        type: 'tool_call',
        toolCall: {
          id: 'tc-1',
          name: 'write_file',
          args: { path: 'index.html', content: PROPOSED_INDEX_HTML },
        },
      },
      delayMs: 700,
    },
    {
      chunk: {
        type: 'tool_result',
        toolCallId: 'tc-1',
        result: 'Proposed index.html (+12)',
        isError: false,
      },
      delayMs: 900,
    },
    {
      chunk: {
        type: 'tool_call',
        toolCall: {
          id: 'tc-2',
          name: 'write_file',
          args: { path: 'styles.css', content: PROPOSED_STYLES_CSS },
        },
      },
      delayMs: 700,
    },
    {
      chunk: {
        type: 'tool_result',
        toolCallId: 'tc-2',
        result: 'Proposed styles.css (+4)',
        isError: false,
      },
      delayMs: 900,
    },
    {
      chunk: {
        type: 'text',
        text: 'Both files are staged in **Changes** — review the diffs and accept or reject each one.',
      },
    },
    { chunk: { type: 'done', stopReason: 'end_turn' }, delayMs: 300 },
  ],
}

/**
 * One finished turn — narration, reads, a failed then retried command, a
 * screenshot and a closing summary — attributed to `model`, so the same
 * transcript renders concisely for a capable model and in full otherwise.
 */
function conciseThreadMessages(model: string, live: boolean): Thread['messages'] {
  return [
    {
      id: `concise-user-${model}`,
      role: 'user',
      content: 'Fix the settings form so Save stays aligned on narrow windows.',
      toolCalls: [],
      createdAt: FIXED_TIME,
    },
    {
      id: `concise-step-1-${model}`,
      role: 'assistant',
      model,
      reasoning: 'The Save button is absolutely positioned; check the form layout first.',
      content: 'Let me look at how the settings form lays out its footer.',
      toolCalls: [
        {
          id: `concise-read-${model}`,
          name: 'read_file',
          args: { path: 'src/renderer/views/settings-dialog.ts' },
          status: 'done',
          result: 'export function mountSettings() { … }',
        },
        {
          id: `concise-edit-${model}`,
          name: 'str_replace',
          args: { path: 'src/renderer/styles/settings.css' },
          status: 'done',
          result: 'Replaced 1 occurrence.',
          editStats: { additions: 4, deletions: 2 },
        },
        {
          id: `concise-test-fail-${model}`,
          name: 'run_shell',
          args: { command: 'pnpm test -- settings-forms' },
          status: 'error',
          result: 'Error: settings-forms.test.ts expected footer to use grid',
        },
        {
          id: `concise-test-pass-${model}`,
          name: 'run_shell',
          args: { command: 'pnpm test -- settings-forms' },
          status: live ? 'running' : 'done',
          result: live ? null : 'ℹ pass 12',
        },
      ],
      createdAt: FIXED_TIME + 1_000,
    },
    ...(live
      ? []
      : [
          {
            id: `concise-step-2-${model}`,
            role: 'assistant' as const,
            model,
            content: 'Capturing the narrow layout to confirm.',
            toolCalls: [
              {
                id: `concise-shot-${model}`,
                name: 'browser_screenshot',
                args: { width: 480 },
                status: 'done' as const,
                result: 'Captured the settings dialog at 480px.',
                images: [
                  {
                    dataUrl: CONCISE_SCREENSHOT,
                    name: 'settings-480px.png',
                    kind: 'screenshot' as const,
                  },
                ],
              },
            ],
            createdAt: FIXED_TIME + 2_000,
          },
          {
            id: `concise-summary-${model}`,
            role: 'assistant' as const,
            model,
            content:
              'Save now stays pinned to the form footer at every width: the footer is a grid instead of an absolutely positioned row. The settings form tests pass.',
            toolCalls: [
              {
                id: `concise-audit-${model}`,
                name: 'workspace_edit_audit',
                args: {},
                status: 'done' as const,
                result: 'Audit complete.',
              },
            ],
            createdAt: FIXED_TIME + 3_000,
          },
        ]),
  ]
}

/**
 * A longer finished thread for the concise view: a tool-and-screenshot turn,
 * back-to-back text answers, a tool turn that ends in text only, a one-line
 * answer and a closing screenshot turn. It exercises the spacing between
 * prompts, hidden process bubbles and replies that a single turn cannot.
 */
function conciseMultiTurnMessages(model: string): Thread['messages'] {
  const turn = (
    n: number,
    prompt: string,
    replies: string[],
    { tools = false, screenshot = false }: { tools?: boolean; screenshot?: boolean } = {},
  ): Thread['messages'] => {
    const at = FIXED_TIME + n * 10_000
    return [
      {
        id: `concise-multi-user-${String(n)}`,
        role: 'user',
        content: prompt,
        toolCalls: [],
        createdAt: at,
      },
      ...(tools
        ? [
            {
              id: `concise-multi-steps-${String(n)}`,
              role: 'assistant' as const,
              model,
              content: '',
              toolCalls: [
                {
                  id: `concise-multi-read-${String(n)}`,
                  name: 'read_file',
                  args: { path: 'src/renderer/views/settings-dialog.ts' },
                  status: 'done' as const,
                  result: 'export function mountSettings() { … }',
                },
                {
                  id: `concise-multi-edit-${String(n)}`,
                  name: 'str_replace',
                  args: { path: 'src/renderer/styles/settings.css' },
                  status: 'done' as const,
                  result: 'Replaced 1 occurrence.',
                  editStats: { additions: 3, deletions: 1 },
                },
              ],
              createdAt: at + 1,
            },
          ]
        : []),
      ...(screenshot
        ? [
            {
              id: `concise-multi-shot-${String(n)}`,
              role: 'assistant' as const,
              model,
              content: 'Capturing the narrow layout.',
              toolCalls: [
                {
                  id: `concise-multi-capture-${String(n)}`,
                  name: 'browser_screenshot',
                  args: { width: 480 },
                  status: 'done' as const,
                  result: 'Captured the settings dialog at 480px.',
                  images: [
                    {
                      dataUrl: CONCISE_SCREENSHOT,
                      name: 'settings-480px.png',
                      kind: 'screenshot' as const,
                    },
                  ],
                },
              ],
              createdAt: at + 2,
            },
          ]
        : []),
      ...replies.map((content, i) => ({
        id: `concise-multi-reply-${String(n)}-${String(i)}`,
        role: 'assistant' as const,
        model,
        content,
        toolCalls: [
          {
            id: `concise-multi-audit-${String(n)}-${String(i)}`,
            name: 'sandbox_network_audit',
            args: {},
            status: 'done' as const,
            result: 'Audit complete.',
          },
        ],
        createdAt: at + 3 + i,
      })),
    ]
  }
  return [
    ...turn(
      1,
      'Fix the settings form so Save stays aligned on narrow windows.',
      ['Save now stays pinned to the footer at every width. The settings form tests pass.'],
      { tools: true, screenshot: true },
    ),
    ...turn(2, 'Why was it misaligned?', [
      'The footer was absolutely positioned, so it ignored the form width.',
      'I switched it to a grid so it follows the content box.',
    ]),
    ...turn(3, 'Rename the helper too.', ['Renamed `pinFooter` to `layoutFooter` in 3 files.'], {
      tools: true,
    }),
    ...turn(4, 'Anything else?', ['No. Nothing else needs changing.']),
    ...turn(5, 'Show me the narrow layout again.', ['Here is the 480px layout after the rename.'], {
      tools: true,
      screenshot: true,
    }),
  ]
}

/** `enabled` is the Concise threads setting; on unless a scenario opts out. */
function conciseThreadScenario(
  id: string,
  label: string,
  model: string,
  {
    live = false,
    enabled = true,
    multiTurn = false,
  }: { live?: boolean; enabled?: boolean; multiTurn?: boolean } = {},
): DemoScenario {
  return {
    id,
    label,
    project: project(`demo-${id}-project`),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model,
      conciseThreadsEnabled: enabled,
      // An opt-out stored on a profile that has already seen the default flip;
      // without the marker, startup would clear it as a pre-default `false`.
      ...(enabled ? {} : { conciseThreadsDefaultMigrated: true }),
    },
    threads: [
      {
        id: `demo-${id}-thread`,
        title: 'Concise thread view',
        status: live ? 'running' : 'idle',
        model,
        messages: multiTurn
          ? [
              ...conciseMultiTurnMessages(model),
              ...(live ? conciseThreadMessages(model, true) : []),
            ]
          : conciseThreadMessages(model, live),
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  }
}

// One parent thread with a live and an archived side chat, and a second thread that
// links to it: shared by the side chat demos.
const SIDE_CHATS_THREADS: Thread[] = [
  {
    id: SIDE_CHATS_MAIN_ID,
    title: 'Fix flaky mermaid e2e',
    status: 'idle',
    gitBranch: 'fix/mermaid-wait',
    model: 'acp:claude-acp#sonnet',
    messages: [
      {
        id: 'sc-user-1',
        role: 'user',
        content: 'The mermaid e2e spec fails about one run in five on CI. Any idea why?',
        toolCalls: [],
        createdAt: FIXED_TIME + 1_000,
      },
      {
        id: 'sc-assistant-1',
        role: 'assistant',
        content: [
          'The spec asserts on the rendered svg right after navigation, but Mermaid renders',
          'asynchronously. See https://webdriver.io/docs/api/element/waitForDisplayed and the',
          `release thread copse://thread/${SIDE_CHATS_OTHER_ID}. Fix proposed in`,
          'https://github.com/acme/widgets/pull/42.',
        ].join(' '),
        toolCalls: [
          {
            id: 'sc-explore-call',
            name: 'explore',
            args: { query: 'waitForExist usages' },
            status: 'done',
            result: '14 matches across 3 specs.',
            subagent: {
              id: 'sc-explore-session',
              kind: 'explore',
              status: 'done',
              prompt: 'Find every waitForExist on the mermaid selector',
              summary: '14 matches across 3 specs.',
              messages: [],
              model: 'acp:claude-acp#haiku',
            },
          },
        ],
        createdAt: FIXED_TIME + 2_000,
      },
    ],
    prRefs: [
      {
        owner: 'acme',
        repo: 'widgets',
        number: 42,
        url: 'https://github.com/acme/widgets/pull/42',
      },
    ],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME + 5_000,
  },
  {
    id: 'sc-side-1',
    title: 'waitForExist vs waitForDisplayed',
    status: 'idle',
    model: 'acp:codex-acp#fast',
    sideChat: { parentThreadId: SIDE_CHATS_MAIN_ID, anchorMessageId: 'sc-assistant-1' },
    unreadAt: FIXED_TIME + 4_000,
    messages: [
      {
        id: 'sc-side1-user',
        role: 'user',
        content: 'What is the difference between waitForExist and waitForDisplayed here?',
        toolCalls: [],
        createdAt: FIXED_TIME + 3_100,
      },
      {
        id: 'sc-side1-assistant',
        role: 'assistant',
        content: [
          'They wait for different things:',
          '',
          '- **`waitForExist`** only checks that the node is in the DOM.',
          '- **`waitForDisplayed`** also needs a non-zero size and no `display: none`.',
          '',
          'Mermaid inserts an empty svg first, so the first one passes too early.',
        ].join('\n'),
        toolCalls: [],
        createdAt: FIXED_TIME + 3_900,
      },
    ],
    prRefs: [],
    links: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: FIXED_TIME + 3_000,
    updatedAt: FIXED_TIME + 4_000,
  },
  {
    id: 'sc-side-2',
    title: 'Is this safe to merge?',
    status: 'idle',
    model: 'acp:claude-acp#sonnet',
    sideChat: { parentThreadId: SIDE_CHATS_MAIN_ID, anchorMessageId: 'sc-user-1' },
    archivedAt: FIXED_TIME + 4_500,
    messages: [],
    messagesLoaded: false,
    prRefs: [],
    links: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: FIXED_TIME + 2_500,
    updatedAt: FIXED_TIME + 4_500,
  },
  {
    id: SIDE_CHATS_OTHER_ID,
    title: 'Release notes draft',
    status: 'idle',
    messages: [
      {
        id: 'sc-other-1',
        role: 'user',
        content: `Include the mermaid fix from copse://thread/${SIDE_CHATS_MAIN_ID}.`,
        toolCalls: [],
        createdAt: FIXED_TIME,
      },
    ],
    prRefs: [],
    links: [{ kind: 'thread', target: SIDE_CHATS_MAIN_ID }],
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME + 1_000,
  },
]

/**
 * The side-chats fixture with a reply that uses what the main transcript renders
 * (a Mermaid diagram, a table, highlighted code) and a multi-line prompt, so a
 * side chat can be checked against the shared message markdown.
 */
const SIDE_CHAT_RICH_THREADS: Thread[] = SIDE_CHATS_THREADS.map((thread) =>
  thread.id === 'sc-side-1'
    ? {
        ...thread,
        title: 'Why does the wait matter?',
        messages: [
          {
            id: 'sc-rich-user',
            role: 'user',
            content: 'Why does the wait matter?\nDraw the sequence.',
            toolCalls: [],
            createdAt: FIXED_TIME + 3_100,
          },
          {
            id: 'sc-rich-assistant',
            role: 'assistant',
            content: [
              'The svg only exists after Mermaid finishes:',
              '',
              '```mermaid',
              'graph TD',
              '  A[Navigate] --> B[Empty svg]',
              '  B --> C[Rendered diagram]',
              '```',
              '',
              '| Wait | Passes on |',
              '| --- | --- |',
              '| waitForExist | Empty svg |',
              '| waitForDisplayed | Rendered diagram |',
              '',
              '```ts',
              "await $('.mermaid svg').waitForDisplayed()",
              '```',
            ].join('\n'),
            toolCalls: [],
            createdAt: FIXED_TIME + 3_900,
          },
        ],
      }
    : thread,
)

function approvalRiskScenario(
  id: string,
  request: NonNullable<DemoScenario['approvalRequests']>[number],
): DemoScenario {
  return {
    id,
    label: request.title,
    project: project(`demo-${id}-project`),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    threads: [
      {
        id: `demo-${id}-thread`,
        title: 'Review requested access',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    approvalRequests: [request],
  }
}

export const DEMO_SCENARIOS: readonly DemoScenario[] = [
  // The first scenario remains the marketing landing walkthrough.
  {
    // First, so a bare `/demo/<branch>/` opens on the walkthrough rather than a
    // visual-test fixture. It is also what the marketing hero iframe embeds.
    id: 'landing',
    label: 'Builds a cupcake site',
    project: project('demo-landing-project', 'Crumb & Bloom', '/demo/crumb-and-bloom'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: LANDING_TRACE.source?.model ?? 'claude-opus-5',
      registeredAcpAgents: [DEMO_CODEX_ACP_AGENT],
      layout: {
        projectsPaneWidth: 240,
        filesPaneWidth: 640,
        filesPaneHeight: 360,
        fileTreeWidth: 140,
      },
    },
    threads: [
      {
        // Empty on purpose: the walkthrough types the prompt into the composer,
        // so the transcript builds from nothing while you watch.
        id: 'demo-landing-thread',
        title: 'Crumb & Bloom coming soon',
        status: 'idle',
        gitBranch: 'main',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    trace: LANDING_TRACE,
    deferProposedDiffPreview: true,
    staticSite: 'sites/cupcakes',
    revealFinalPreview: true,
  },
  {
    // Exercises the proposed-diff path end to end: the replayed `write_file`
    // calls travel the same route a real edit does (demo-api → `agent:show-diff`
    // → Changes panel), so this fixture fails if that wiring breaks.
    //
    // Hand-written, unlike `landing`: it is a fixture for a panel state, not a
    // recording of a turn that happened. `DEMO_TRACE` provenance rules apply to
    // `demo-traces/`, not to fixtures declared here.
    id: 'proposed-diff',
    label: 'Agent-proposed edits open the Changes panel',
    project: project('demo-proposed-diff-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-proposed-diff-thread',
        title: 'Proposed edits',
        status: 'idle',
        gitBranch: 'main',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    trace: PROPOSED_DIFF_TRACE,
  },
  {
    id: 'chat-reading-layout',
    label: 'Readable assistant responses',
    project: project('demo-reading-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-reading-thread',
        title: 'Readable assistant responses',
        status: 'idle',
        messages: [
          {
            id: 'demo-reading-user',
            role: 'user',
            content: 'Show an answer with paragraphs, lists, and code.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
          {
            id: 'demo-reading-assistant',
            role: 'assistant',
            content: readingLayoutContent,
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    trace: READING_LAYOUT_TRACE,
  },
  {
    id: 'markdown-list-indent',
    label: 'Markdown list indentation',
    project: project('demo-markdown-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-markdown-thread',
        title: 'Markdown list indentation',
        status: 'idle',
        messages: [
          {
            id: 'demo-markdown-assistant',
            role: 'assistant',
            content: markdownContent,
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'container-run',
    label: 'Unattended container run',
    project: project('demo-container-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: 'claude-sonnet-4-6',
      containerRunsEnabled: true,
    },
    threads: [
      {
        id: 'demo-container-thread',
        title: 'Clear the lint backlog',
        status: 'idle',
        gitBranch: 'demo/lint-backlog',
        messages: [
          {
            id: 'demo-container-user',
            role: 'user',
            content: 'Clear the lint backlog and open a PR.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 412_310, outputTokens: 38_902 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    containerRun: {
      threadId: 'demo-container-thread',
      runtimeId: 'run-demo-1',
      phase: 'finished',
      startedAt: FIXED_TIME,
      finishedAt: FIXED_TIME + 23 * 60_000,
      prompt: 'Clear the lint suppression backlog in the renderer views',
      model: 'claude-sonnet-4-6',
      egressAllowlist: ['inference.copse.internal:443'],
      credential: 'host',
      settings: {
        budgets: { wallClockMs: 180_000, tokenCeiling: 20_000 },
        installDependencies: false,
      },
      warnings: [],
      checkout: {
        root: '/Users/dev/projects/demo/.copse/worktrees/demo-container-thread',
        mode: 'worktree',
        branch: 'demo/lint-backlog',
      },
      log: [
        '[thread-container] carry-in 9b1b901683b9 as refs/copse/carry-in/run-demo-1',
        '[thread-container] starting copse-run-demo-1 from copse-worker:local',
        '[guest] [worker] egress proxy on 127.0.0.1:3128, token-gated',
        '[guest] [worker] project sandbox: none; the container is the sandbox',
        '[guest] [worker] done: completed; prompts=0 deferrals=1 commits=3',
        '[thread-container] carry-out fetched to refs/copse/runs/run-demo-1',
      ],
      record: {
        runtimeId: 'run-demo-1',
        threadId: 'demo-container-thread',
        startedAt: FIXED_TIME,
        finishedAt: FIXED_TIME + 23 * 60_000,
        image: 'copse-worker:local',
        imageDigest: 'sha256:0c1f2e3d4c5b6a798877665544332211aabbccddeeff00112233445566778899',
        attestation: {
          runtimeId: 'run-demo-1',
          image: 'copse-worker:local',
          user: 1001,
          readOnlyRootfs: true,
          capDropAll: true,
          noNewPrivileges: true,
          pidsLimit: 512,
          memoryLimit: '4g',
          network: 'brokered',
          egressAllowlist: ['inference.copse.internal:443'],
          hostMounts: ['/run/copse', '/run/copse/state', '/run/copse/out'],
        },
        egress: [{ at: FIXED_TIME, origin: 'inference.copse.internal:443', event: 'connect' }],
        result: {
          threadId: 'demo-container-thread',
          stopReason: 'completed',
          usage: { inputTokens: 412_310, outputTokens: 38_902 },
          harness: 'copse',
          promptsAttempted: 0,
          denials: [],
          deferrals: [
            {
              id: 'd1',
              title: 'Outward effect needs review',
              subject: 'shell command (arguments omitted)',
              reasons: ['git push publishes commits to a remote'],
            },
          ],
          commits: [
            'a1b2c3d fix(lint): remove unused imports across src/main',
            'b2c3d4e fix(lint): prefer nullish coalescing in providers',
            'c3d4e5f chore: rerun formatter',
          ],
          containment: { declared: true, declineReason: null, projectSandbox: false },
          toolNames: ['run_shell', 'read_file', 'write_file'],
          finalText:
            'Cleared the lint backlog in three commits. The push is waiting for your review.',
        },
        transcript: [
          {
            id: 'guest-1',
            role: 'assistant',
            content: 'Reading the lint report to see which suppressions are still needed.',
            toolCalls: [
              {
                id: 'guest-t1',
                name: 'run_shell',
                args: { command: 'pnpm run lint -- --format json' },
                status: 'done',
                result: '14 suppressions, 11 of them for rules that no longer fire',
              },
              {
                id: 'guest-t2',
                name: 'str_replace',
                args: { path: 'src/main/providers/openai.ts' },
                status: 'done',
                result: 'Replaced 1 occurrence',
                editStats: { additions: 1, deletions: 3 },
              },
            ],
            createdAt: FIXED_TIME + 60_000,
          },
          {
            id: 'guest-2',
            role: 'assistant',
            content:
              'Cleared the lint backlog in three commits. The push is waiting for your review.',
            toolCalls: [],
            createdAt: FIXED_TIME + 22 * 60_000,
          },
        ],
        carryIn: { sha: '9b1b901683b9f0e5b2a3c4d5e6f708192a3b4c5d', dirty: false },
        carryOut: { expected: true, ref: 'refs/copse/runs/run-demo-1', error: null },
        containerExit: 0,
        credential: 'host',
        teardown: 'removed',
        cleanupError: null,
        secretCanary: { present: false, detail: 'canary absent from every surface' },
      },
      error: null,
      continuedFrom: null,
    },
  },
  {
    id: 'container-run-live',
    label: 'Watching a container run as it goes',
    project: project('demo-container-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: 'claude-sonnet-4-6',
      containerRunsEnabled: true,
    },
    threads: [
      {
        id: 'demo-container-thread',
        title: 'Clear the lint backlog',
        status: 'idle',
        gitBranch: 'demo/lint-backlog',
        messages: [
          {
            id: 'demo-container-user',
            role: 'user',
            content: 'Clear the lint backlog and open a PR.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 120_400, outputTokens: 9_800 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    // A run still going: the card shows what the turn has come to so far
    // (R5 step 2), not the log, with the call it is in the middle of running.
    containerRun: {
      threadId: 'demo-container-thread',
      runtimeId: 'run-demo-live',
      phase: 'running',
      startedAt: FIXED_TIME,
      finishedAt: null,
      prompt: 'Clear the lint suppression backlog in the renderer views',
      model: 'claude-sonnet-4-6',
      egressAllowlist: ['inference.copse.internal:443'],
      credential: 'host',
      warnings: [],
      checkout: null,
      log: [
        '[thread-container] starting copse-run-demo-live from copse-worker:local',
        '[guest] [worker] egress proxy on 127.0.0.1:3128, token-gated',
      ],
      transcript: [
        {
          id: 'guest-1',
          role: 'assistant',
          reasoning:
            'The report lists suppressions by rule; start with the ones that no longer fire.',
          content: 'Reading the lint report to see which suppressions are still needed.',
          toolCalls: [
            {
              id: 'guest-t1',
              name: 'run_shell',
              args: { command: 'pnpm run lint -- --format json' },
              status: 'done',
              result: '14 suppressions, 11 of them for rules that no longer fire',
            },
          ],
          createdAt: FIXED_TIME + 60_000,
        },
        {
          id: 'follow-up-1',
          role: 'user',
          content: 'Leave the suppressions in the test helpers alone.',
          toolCalls: [],
          createdAt: FIXED_TIME + 3 * 60_000,
        },
        {
          id: 'guest-2',
          role: 'assistant',
          content: 'Removing the eleven stale suppressions, then running the lint again.',
          toolCalls: [
            {
              id: 'guest-t2',
              name: 'run_shell',
              args: { command: 'pnpm run lint' },
              status: 'running',
              result: null,
            },
          ],
          createdAt: FIXED_TIME + 4 * 60_000,
        },
      ],
      record: null,
      error: null,
      continuedFrom: null,
    },
  },
  {
    id: 'balanced-model-label',
    label: 'Balanced model rule label',
    trace: {
      id: 'balanced-model-resolution',
      label: 'Balanced resolves before the first token',
      prompt: 'Show the concrete model for this turn.',
      steps: [
        {
          chunk: {
            type: 'turn_parameters',
            model: 'claude-sonnet-4-6',
            parameters: {},
            requestedModel: 'auto:balanced',
          },
        },
        { delayMs: 5000, chunk: { type: 'text', text: 'This turn runs on Claude Sonnet 4.6.' } },
        { chunk: { type: 'done', stopReason: 'end_turn' } },
      ],
    },
    project: project('demo-balanced-model-label-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: 'auto:balanced',
    },
    threads: [
      {
        id: 'demo-balanced-model-label-thread',
        title: 'Balanced model label',
        status: 'idle',
        model: 'auto:balanced',
        messages: [
          {
            id: 'demo-balanced-model-label-user',
            role: 'user',
            content: 'Keep this conversation on the balanced model rule.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'prompt-model-first-ask',
    label: 'Prompt matching without transcript diagnostics',
    trace: {
      id: 'prompt-model-first-ask',
      label: 'The first ask pins the model in the picker',
      prompt: 'Check for typos in the README',
      steps: [
        {
          chunk: {
            type: 'turn_parameters',
            model: 'claude-haiku-4-5',
            parameters: {},
            requestedModel: 'auto:match-prompt',
          },
        },
        { delayMs: 2000, chunk: { type: 'text', text: 'I’ll check the README for typos.' } },
        { chunk: { type: 'done', stopReason: 'end_turn' } },
      ],
    },
    project: project('demo-prompt-model-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: 'auto:match-prompt',
    },
    threads: [
      {
        id: 'demo-prompt-model-thread',
        title: 'README typo check',
        status: 'idle',
        model: 'auto:match-prompt',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'footer-compact',
    label: 'Responsive composer footer',
    project: project('demo-footer-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: 'lmstudio:qwen/qwen3.6-35b-a3b',
      // Copy/export overflow actions are developer-mode gated; the geometry
      // demo needs them visible to exercise `.footer-overflow`.
      developerMode: true,
      containerRunsEnabled: true,
    },
    threads: [
      {
        id: 'demo-footer-thread',
        title: 'Footer compact layout',
        status: 'idle',
        gitBranch: 'demo/responsive-footer-layout',
        messages: [
          {
            id: 'demo-footer-user',
            role: 'user',
            content: 'Check footer layout at narrow widths.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: FOOTER_INPUT_TOKENS, outputTokens: FOOTER_OUTPUT_TOKENS },
        contextSnapshot: {
          contextWindow: 200_000,
          conversationBudget: 180_000,
          conversationTokens: 9_000,
          fillRatio: 0.05,
          updatedAt: FIXED_TIME,
        },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'subagent-display',
    label: 'Subagent display visual reference',
    project: project('demo-subagent-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-subagent-thread',
        title: 'Subagent display test',
        status: 'idle',
        messages: [
          {
            id: 'demo-subagent-assistant',
            role: 'assistant',
            content: 'Here is what the subagent found.',
            toolCalls: [
              {
                id: 'demo-explore-call',
                name: 'explore',
                args: { query: 'Find README' },
                status: 'done',
                result: 'README describes Copse setup and dev workflow.',
                subagent: {
                  id: 'demo-explore-session',
                  kind: 'explore',
                  status: 'done',
                  prompt: 'Find README',
                  summary: 'README describes Copse setup and dev workflow.',
                  messages: [
                    {
                      id: 'demo-explore-message-1',
                      role: 'assistant',
                      content: 'Reading **README.md** for project overview.',
                      toolCalls: [
                        {
                          id: 'demo-inner-read',
                          name: 'read_file',
                          args: { path: 'README.md' },
                          status: 'done',
                          result: '# Copse\n',
                        },
                      ],
                    },
                    {
                      id: 'demo-explore-message-2',
                      role: 'assistant',
                      content: 'README describes Copse setup and dev workflow.',
                      toolCalls: [],
                    },
                  ],
                },
              },
              {
                id: 'demo-custom-agent-call',
                name: 'task',
                args: {
                  subagent_type: 'security-reviewer',
                  prompt: 'Review the authentication changes for security regressions.',
                },
                status: 'done',
                result: 'No authentication bypasses found.',
                subagent: {
                  id: 'demo-custom-agent-session',
                  kind: 'custom',
                  status: 'done',
                  prompt: 'Review the authentication changes for security regressions.',
                  summary: 'No authentication bypasses found.',
                  model: 'claude-opus-4-8',
                  agentName: 'security-reviewer',
                  agentColor: '#c084fc',
                  messages: [
                    {
                      id: 'demo-custom-agent-message-1',
                      role: 'assistant',
                      content: 'No authentication bypasses found.',
                      toolCalls: [],
                    },
                  ],
                },
              },
            ],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    // #1433 Fix 0: an explore result is the summary plus harness-copied
    // verbatim excerpts. The card shows the summary once (in the timeline) and
    // only the excerpts below it.
    id: 'explore-excerpts',
    label: 'Explore result with verbatim excerpts',
    project: project('demo-explore-excerpts-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-explore-excerpts-thread',
        title: 'Explore excerpts',
        status: 'idle',
        messages: [
          {
            id: 'demo-explore-excerpts-assistant',
            role: 'assistant',
            content: 'The Enter handler is in wireToolbar.',
            toolCalls: [
              {
                id: 'demo-explore-excerpts-call',
                name: 'explore',
                args: { query: 'How does wireToolbar submit the URL?' },
                status: 'done',
                result: [
                  'wireToolbar submits the URL on Enter in browser-pane.ts.',
                  '',
                  '---',
                  '',
                  'Verbatim excerpts — copied exactly from the files the explorer read, byte for byte. The summary above is prose with approximate line numbers; copy str_replace old_string from these blocks instead.',
                  '',
                  '`src/renderer/browser-pane.ts` lines 291–295:',
                  '```',
                  "  urlInput.addEventListener('keydown', (event) => {\n    if (event.key === 'Enter') {\n      submitUrl(urlInput.value)\n    }\n  })",
                  '```',
                ].join('\n'),
                subagent: {
                  id: 'demo-explore-excerpts-session',
                  kind: 'explore',
                  status: 'done',
                  prompt: 'How does wireToolbar submit the URL?',
                  summary: 'wireToolbar submits the URL on Enter in browser-pane.ts.',
                  messages: [
                    {
                      id: 'demo-explore-excerpts-message-1',
                      role: 'assistant',
                      content: 'Reading **browser-pane.ts** around wireToolbar.',
                      toolCalls: [
                        {
                          id: 'demo-explore-excerpts-read',
                          name: 'read_file',
                          args: {
                            path: 'src/renderer/browser-pane.ts',
                            start_line: 291,
                            end_line: 295,
                          },
                          status: 'done',
                          result:
                            "  urlInput.addEventListener('keydown', (event) => {\n    if (event.key === 'Enter') {\n      submitUrl(urlInput.value)\n    }\n  })",
                        },
                      ],
                    },
                    {
                      id: 'demo-explore-excerpts-message-2',
                      role: 'assistant',
                      content: 'wireToolbar submits the URL on Enter in browser-pane.ts.',
                      toolCalls: [],
                    },
                  ],
                },
              },
            ],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    // #1433 Fix 0b: read_explored quotes lines an explore call already read.
    id: 'read-explored',
    label: 'Quote explored lines',
    project: project('demo-read-explored-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-read-explored-thread',
        title: 'Read explored',
        status: 'idle',
        messages: [
          {
            id: 'demo-read-explored-assistant',
            role: 'assistant',
            content: 'Quoting the whole function before editing it.',
            toolCalls: [
              {
                id: 'demo-read-explored-call',
                name: 'read_explored',
                args: { path: 'src/renderer/browser-pane.ts', start_line: 289, end_line: 296 },
                status: 'done',
                resultFormat: 'markdown',
                result:
                  "`src/renderer/browser-pane.ts` lines 289–296:\n```\nexport function wireToolbar(urlInput: HTMLInputElement): void {\n  urlInput.addEventListener('keydown', (event) => {\n    if (event.key === 'Enter') {\n      submitUrl(urlInput.value)\n    }\n  })\n}\n```",
              },
            ],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    // #728: a subagent-backed explore must stay its own card when a sibling
    // read_file would otherwise fold both into a "Read files" group.
    id: 'subagent-ungrouped',
    label: 'Subagent stays ungrouped beside reading tools',
    project: project('demo-subagent-ungrouped-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-subagent-ungrouped-thread',
        title: 'Subagent ungrouped',
        status: 'idle',
        messages: [
          {
            id: 'demo-subagent-ungrouped-assistant',
            role: 'assistant',
            content: 'Explored the repo and read the README.',
            toolCalls: [
              {
                id: 'demo-ungrouped-explore',
                name: 'explore',
                args: { query: 'Find README' },
                status: 'done',
                result: 'README describes Copse setup.',
                subagent: {
                  id: 'demo-ungrouped-session',
                  kind: 'explore',
                  status: 'done',
                  prompt: 'Find README',
                  summary: 'README describes Copse setup.',
                  messages: [
                    {
                      id: 'demo-ungrouped-msg',
                      role: 'assistant',
                      content: 'Found **README.md**.',
                      toolCalls: [],
                    },
                  ],
                },
              },
              {
                id: 'demo-ungrouped-read',
                name: 'read_file',
                args: { path: 'README.md' },
                status: 'done',
                result: '# Copse\n',
              },
            ],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'semantic-search-markdown',
    label: 'Semantic search subagent markdown',
    project: project('demo-semantic-search-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-semantic-search-thread',
        title: 'Mechanism Explained',
        status: 'idle',
        messages: [
          {
            id: 'demo-semantic-user',
            role: 'user',
            content: 'is there semantic search',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
          {
            id: 'demo-semantic-assistant',
            role: 'assistant',
            content:
              "Good find — there *is* semantic search in the agent's code search routing. Let me explore it.",
            toolCalls: [
              {
                id: 'demo-semantic-explore',
                name: 'explore',
                args: { query: 'How is semantic search routed?' },
                status: 'done',
                result: semanticSearchSummary,
                subagent: {
                  id: 'demo-semantic-session',
                  kind: 'explore',
                  status: 'done',
                  prompt: 'How is semantic search routed?',
                  summary: semanticSearchSummary,
                  messages: [
                    {
                      id: 'demo-semantic-summary',
                      role: 'assistant',
                      content: semanticSearchSummary,
                      toolCalls: [],
                    },
                  ],
                },
              },
            ],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'approval-thread-switch-scroll',
    label: 'Switch between threads awaiting permission',
    project: project('demo-approval-scroll-project'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    threads: ['a', 'b'].map((suffix): Thread => ({
      id: `demo-approval-scroll-${suffix}`,
      title: `Permission wait ${suffix.toUpperCase()}`,
      status: 'running',
      messages: Array.from({ length: 20 }, (_, index) => ({
        id: `approval-scroll-${suffix}-${String(index)}`,
        role: index % 2 === 0 ? 'user' : 'assistant',
        content:
          index === 19
            ? `The checks are ready. I need permission to run command ${suffix.toUpperCase()}.`
            : index % 2 === 0
              ? `Review step ${String(index / 2 + 1)} for thread ${suffix.toUpperCase()}.`
              : 'I checked the relevant code and recorded the result. The next check will confirm the remaining behavior.',
        toolCalls:
          index === 19
            ? [
                {
                  id: `approval-scroll-tool-${suffix}`,
                  name: 'run_shell',
                  args: { command: `node scripts/check-${suffix}.mjs` },
                  status: 'running',
                  result: '',
                },
              ]
            : [],
        createdAt: FIXED_TIME + index,
      })),
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: FIXED_TIME,
      updatedAt: FIXED_TIME,
    })),
    approvalRequests: ['a', 'b'].map((suffix) => ({
      id: `approval-scroll-request-${suffix}`,
      threadId: `demo-approval-scroll-${suffix}`,
      title: 'Run outside sandbox?',
      body: `node scripts/check-${suffix}.mjs`,
      bodyFooter: 'Allow running it once outside the sandbox?',
      type: 'shell',
    })),
  },
  {
    id: 'approval-light-accent',
    label: 'Light-theme approval with a bright accent',
    project: project('demo-approval-light-accent-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'light',
      uiAccentColor: '#20FD85',
      uiTintColor: '#244C25',
      uiTintStrength: 'subtle',
    },
    threads: [
      {
        id: 'demo-approval-light-accent-thread',
        title: 'Approval contrast',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    approvalRequests: [
      {
        id: 'demo-approval-light-accent-request',
        title: 'Run outside sandbox?',
        body: 'npm install',
        bodyAdvice:
          'The project sandbox would block this command:\n• Installs or updates packages, which downloads and runs code from the internet',
        bodyFooter: 'Allow running it once outside the sandbox?',
        type: 'shell',
      },
    ],
  },
  {
    // Companion to `approval-light-accent`: same bright accent, same light theme,
    // but aimed at the surfaces issue #2486/#2488/#2483 reported rather than the
    // approval dialog. The accent matters — light derives `--accent` as 30% of it
    // mixed with black, so a bright one makes the derived tier unmistakably dark
    // and any control that fills with it instead of `--accent-fill` shows up.
    id: 'light-contrast-surfaces',
    label: 'Light-theme syntax, fills, and selection',
    project: project('demo-light-contrast-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'light',
      uiAccentColor: '#20FD85',
      uiTintColor: '#244C25',
      uiTintStrength: 'subtle',
    },
    threads: [
      {
        id: 'demo-light-contrast-thread',
        title: 'Light-theme contrast',
        status: 'idle',
        messages: [
          {
            id: 'demo-light-contrast-assistant',
            role: 'assistant',
            content: syntaxContrastContent,
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'approval-grouped-shell-commands',
    label: 'Grouped outside-sandbox command approval',
    project: project('demo-approval-grouped-shell-commands-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-approval-grouped-shell-commands-thread',
        title: 'Measuring oracle execution time',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    approvalRequests: [
      {
        id: 'demo-approval-grouped-shell-commands-oracle',
        title: 'Run outside sandbox?',
        body: 'node .tmp/dep-candidates.mjs',
        bodyAdvice:
          "The project sandbox would block this command:\n• Runs a script file from the project, so Copse can't tell what it does\n\nThis runs with your user account’s access to files and the network, beyond the project sandbox.",
        bodyFooter: 'Allow running it once outside the sandbox?',
        type: 'shell',
      },
      {
        id: 'demo-approval-grouped-shell-commands-syntax',
        title: 'Run outside sandbox?',
        body: 'mkdir -p node_modules && ln -s ../.tmp/validation/node_modules.partial/.pnpm/esbuild@0.28.2/node_modules/esbuild node_modules/esbuild',
        bodyAdvice:
          'The project sandbox would block this command:\n• Reaches outside the project with a ../ path\n\nThis runs with your user account’s access to files and the network, beyond the project sandbox.',
        bodyFooter: 'Allow running it once outside the sandbox?',
        type: 'shell',
      },
      {
        id: 'demo-approval-grouped-shell-commands-test',
        title: 'Run outside sandbox?',
        body: 'ln -s ../.tmp/validation/node_modules.partial/.pnpm/esbuild@0.28.2/node_modules/esbuild node_modules/esbuild',
        bodyAdvice:
          'The project sandbox would block this command:\n• Reaches outside the project with a ../ path\n\nThis runs with your user account’s access to files and the network, beyond the project sandbox.',
        bodyFooter: 'Allow running it once outside the sandbox?',
        type: 'shell',
      },
    ],
  },
  {
    id: 'approval-long-code',
    label: 'Long code command approval',
    project: project('demo-approval-long-code-project'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    threads: [
      {
        id: 'demo-approval-long-code-thread',
        title: 'Review the generated script',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    approvalRequests: [
      {
        id: 'demo-approval-long-code-request',
        title: 'Run outside sandbox?',
        body: [
          "node <<'SCRIPT'",
          ...Array.from(
            { length: 40 },
            (_, index) => `console.log('Checking generated source line ${String(index + 1)}')`,
          ),
          'SCRIPT',
        ].join('\n'),
        bodyAdvice:
          'The project sandbox would block this command:\n• Runs generated code from standard input, so Copse cannot inspect the resulting file accesses\n\nThis runs with your user account’s access to files and the network, beyond the project sandbox.',
        bodyFooter: 'Allow running this code once outside the sandbox?',
        type: 'shell',
      },
    ],
  },
  {
    id: 'approval-mixed-prose-code',
    label: 'Approval with paragraphs and code blocks',
    project: project('demo-approval-mixed-prose-code-project'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    threads: [
      {
        id: 'demo-approval-mixed-prose-code-thread',
        title: 'Review the project setup',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    approvalRequests: [
      {
        id: 'demo-approval-mixed-prose-code-setup',
        title: 'Run setup script?',
        body: "node <<'SCRIPT'\nconst packages = ['core', 'ui']\nconsole.log(packages.join(', '))\nSCRIPT",
        bodyAdvice:
          'The setup script checks local dependencies.\n\nIt runs generated JavaScript, so Copse cannot determine every file it may access.',
        bodyFooter: 'Allow the setup script to run once?',
        type: 'shell',
      },
      {
        id: 'demo-approval-mixed-prose-code-preview',
        title: 'Preview migration?',
        body: "node <<'SCRIPT'\nconst changes = ['add index', 'copy rows']\nconsole.log(changes.join('\\n'))\nSCRIPT",
        bodyAdvice:
          'The migration preview reads project data and prints the planned changes.\n\nIt opens a local resource outside the project sandbox.',
        bodyFooter: 'Allow the migration preview to run once?',
        type: 'shell',
      },
      {
        id: 'demo-approval-mixed-prose-code-apply',
        title: 'Apply generated patch?',
        body: "node <<'SCRIPT'\nconst target = 'src/generated/index.ts'\nconsole.log('Writing', target)\nSCRIPT",
        bodyAdvice:
          'The final step writes the generated patch into the project.\n\nReview the target before allowing this command to run.',
        bodyFooter: 'Allow the patch command to run once?',
        type: 'shell',
      },
    ],
  },
  {
    id: 'product-announcements-fresh',
    label: 'Product announcements — fresh',
    project: project('demo-announcements-project'),
    settings: { onboardingCompleted: false, theme: 'dark', acknowledgedProductAnnouncements: [] },
    threads: [
      {
        id: 'demo-announcements-thread',
        title: 'Polish the release',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    // The real shipped catalog (not sample copy) for an existing profile.
    id: 'product-announcements-shipped',
    label: 'Product announcements — shipped catalog',
    project: project('demo-announcements-project'),
    settings: { onboardingCompleted: true, theme: 'dark', acknowledgedProductAnnouncements: [] },
    threads: [
      {
        id: 'demo-announcements-thread',
        title: 'Polish the release',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'product-announcements-existing',
    label: 'Product announcements — existing',
    project: project('demo-announcements-project'),
    settings: { onboardingCompleted: true, theme: 'dark', acknowledgedProductAnnouncements: [] },
    threads: [
      {
        id: 'demo-announcements-thread',
        title: 'Polish the release',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'product-announcements-update',
    label: 'Product announcements — update',
    project: project('demo-announcements-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      acknowledgedProductAnnouncements: ['demo-compact-released'],
    },
    threads: [
      {
        id: 'demo-announcements-thread',
        title: 'Polish the release',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'product-announcements-seen',
    label: 'Product announcements — seen',
    project: project('demo-announcements-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      acknowledgedProductAnnouncements: ['demo-compact-released', 'demo-announcements-ready'],
    },
    threads: [
      {
        id: 'demo-announcements-thread',
        title: 'Polish the release',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'update-prompt-changelog',
    label: 'Update prompt listing every missed release',
    project: project('demo-update-prompt-changelog-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-update-prompt-changelog-thread',
        title: 'Weekly release cadence',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    updatePromptRequests: [
      {
        id: 'demo-update-prompt-changelog',
        message: 'Copse 0.1.0-beta.11 is available',
        detail: 'Download the update now? You can install it immediately once downloaded.',
        changelog: [
          {
            version: '0.1.0-beta.11',
            notes: [
              '- The Browser pane restores its tabs when Copse is reopened.',
              '- Tool calls that miss a numeric bound run at the cap instead of failing.',
              '',
              '## Known issues',
              '',
              '- Restored tabs do not keep their scroll position.',
            ].join('\n'),
          },
          {
            version: '0.1.0-beta.10',
            // Release notes arrive over the network: markup must render inert.
            notes:
              '- Faster `find_files` on large repositories.\n- <img src="x" onerror="document.body.dataset.pwned=1"><script>document.body.dataset.pwned=1</script>Hardened update checks.',
          },
          { version: '0.1.0-beta.9', notes: '' },
        ],
        changelogUrl: 'https://github.com/copse-dev/copse-releases/releases',
        buttons: ['Download', 'Later'],
        defaultIndex: 0,
        cancelIndex: 1,
      },
    ],
  },
  {
    id: 'vnc-discovered-ports',
    label: 'Remote desktop discovered-port list with one selected',
    project: project('demo-vnc-discovered-ports-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      vncEnabled: true,
    },
    threads: [
      {
        id: 'demo-vnc-discovered-ports-thread',
        title: 'Remote desktop',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    vncDiscoveredPorts: [5900, 5901, 5902],
  },
  {
    id: 'vnc-saved-login',
    label: 'Remote desktop device with a saved login in a narrow rail',
    project: project('demo-vnc-saved-login-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      vncEnabled: true,
    },
    threads: [
      {
        id: 'demo-vnc-saved-login-thread',
        title: 'Remote desktop',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    vncDiscoveredPorts: [5900],
    vncSavedLogin: { username: 'saved-user' },
  },
  {
    id: 'inline-thread-reference',
    label: 'Inline thread reference chip geometry',
    project: project('demo-inline-thread-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-inline-thread-active',
        title: 'Compare thread context',
        status: 'idle',
        messages: [
          {
            id: 'demo-inline-thread-user',
            role: 'user',
            content: 'Earlier: \uFFFC confirmed the current outline.',
            attachments: [{ kind: 'thread', label: 'Existing thread reference' }],
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      {
        id: 'demo-inline-thread-reference',
        title: 'TypeSafe inference',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 60_000,
        updatedAt: FIXED_TIME - 60_000,
      },
    ],
  },
  {
    id: 'settings-footer',
    label: 'Settings scroll + sticky footer geometry',
    project: project('demo-settings-footer-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    mobileCompanion: { url: MOBILE_COMPANION_DEMO_URL, qrSvg: MOBILE_COMPANION_DEMO_QR_SVG },
    threads: [
      {
        id: 'demo-settings-footer-thread',
        title: 'Settings footer',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'plugin-install-review',
    label: 'Plugin catalogue install review',
    project: project('demo-plugin-install-review-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-plugin-install-review-thread',
        title: 'Plugin install review',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    // The Figma package as reviewed at its pinned catalogue revision.
    pluginInstallReview: {
      token: 'demo-plugin-install-review',
      catalogId: 'https://github.com/figma/mcp-server-guide#',
      pluginId: 'figma',
      name: 'figma',
      description:
        'Figma design platform integration. Access design files, extract component information, read design tokens, and translate designs into code.',
      publisher: 'figma',
      contentHash: 'sha256:3e8e1e7aecedae788bc34903a3708818d3f161ea381583084e971a2804c298a3',
      revision: '172920731eedf414e9b22ae60017d9a5b6c9f81f',
      skillCount: 14,
      mcpServerCount: 1,
      skills: [
        'skills/figma-code-connect/SKILL.md',
        'skills/figma-create-new-file/SKILL.md',
        'skills/figma-design-to-code/SKILL.md',
        'skills/figma-generate-design/SKILL.md',
        'skills/figma-generate-diagram/SKILL.md',
        'skills/figma-generate-library/SKILL.md',
        'skills/figma-generative-plugins/SKILL.md',
        'skills/figma-implement-motion/SKILL.md',
        'skills/figma-shaders/SKILL.md',
        'skills/figma-swiftui/SKILL.md',
        'skills/figma-use-figjam/SKILL.md',
        'skills/figma-use-motion/SKILL.md',
        'skills/figma-use-slides/SKILL.md',
        'skills/figma-use/SKILL.md',
      ],
      mcpServers: [
        { name: 'figma', transport: 'streamable-http', target: 'https://mcp.figma.com/mcp' },
      ],
      warnings: [
        'MCP server "figma" won\'t connect: Figma only admits MCP apps it has approved, and Copse isn\'t one yet. The skills still work.',
      ],
      provenance: 'unsigned',
      operation: 'install',
    },
  },
  {
    id: 'mcp-sign-in',
    label: 'MCP servers that sign in with OAuth',
    project: project('demo-mcp-sign-in-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-mcp-sign-in-thread',
        title: 'MCP sign-in',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    mcpServers: [
      {
        name: 'design-system',
        transport: 'http',
        state: 'error',
        error: 'Sign-in required',
        auth: 'required',
        toolCount: 0,
        tools: [],
        origin: 'user',
        source: '/Users/demo/.cursor/mcp.json',
        originDetail: 'mcp.json',
        userEnabled: true,
        configDisabled: false,
      },
      {
        name: 'issues',
        transport: 'http',
        state: 'connected',
        auth: 'signed-in',
        toolCount: 3,
        tools: ['list_issues', 'get_issue', 'create_issue'],
        origin: 'user',
        source: '/Users/demo/.cursor/mcp.json',
        originDetail: 'mcp.json',
        userEnabled: true,
        configDisabled: false,
      },
    ],
  },
  {
    id: 'automation-permissions',
    label: 'Automation permission preferences',
    project: project('demo-automation-permissions-project', 'Copse', '/demo/copse'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-automation-permissions-thread',
        title: 'Automation permissions',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    // Per-model generation parameters. The scenario only has to seed the chat
    // model and its saved parameters — open Settings → General → Models in the
    // preview and the section renders itself against that selection. Uses an
    // OpenRouter model so all three controls are offered (a current Claude model
    // would show the reasoning ladder alone).
    id: 'model-parameters',
    label: 'Per-model reasoning / temperature / top-p',
    project: project('demo-model-parameters-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: 'openrouter:deepseek/deepseek-v4-flash-0731',
      modelParameters: {
        'openrouter:deepseek/deepseek-v4-flash-0731': {
          reasoning: 'max',
          temperature: 1,
          topP: 0.95,
        },
        'claude-opus-5': { reasoning: 'xhigh' },
      },
    },
    threads: [
      {
        id: 'demo-model-parameters-thread',
        title: 'Model parameters',
        status: 'idle',
        // A thread-level dial so the composer footer shows its set state
        // alongside the Settings block.
        model: 'claude-opus-5',
        reasoning: 'max',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'thread-hydration',
    label: 'Thread switch hydration notice',
    project: project('demo-thread-hydration-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // The state under test is the moment after selecting a thread whose
    // transcript has not been read yet while its agent run is still going:
    // metadata only, no messages, status running. holdThreadHydration keeps
    // the loading notice on screen instead of letting it resolve instantly.
    holdThreadHydration: true,
    threads: [
      {
        id: 'demo-thread-hydration-thread',
        title: 'Long refactor still running',
        status: 'running',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'thread-hydration-failed',
    label: 'Thread switch hydration failure',
    project: project('demo-thread-hydration-failed-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // Same mid-switch moment as `thread-hydration`, but the transcript read
    // rejects: the pane must render the honest failure line and let the live
    // activity row through (the agent is still running).
    failThreadHydration: true,
    threads: [
      {
        id: 'demo-thread-hydration-failed-thread',
        title: 'Long refactor still running',
        status: 'running',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'apple-development',
    label: 'Apple Development test profile',
    project: project('demo-apple-development-project', 'DemoApp', '/demo/DemoApp'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-apple-development-thread',
        title: 'Apple Development demo',
        status: 'idle',
        messages: [
          {
            id: 'demo-apple-user',
            role: 'user',
            content: 'Build and test DemoApp on the selected iPhone Simulator.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
          {
            id: 'demo-apple-assistant',
            role: 'assistant',
            content: 'The panel shows the latest Apple Development operation for this thread.',
            toolCalls: [],
            createdAt: FIXED_TIME + 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME + 4_000,
      },
    ],
    appleDevelopmentState: {
      pluginEnabled: true,
      enrolled: true,
      supportedHost: true,
      toolchain: {
        developerDir: '/Applications/Xcode.app/Contents/Developer',
        version: 'Xcode 26.6',
      },
      candidates: [
        {
          id: 'ios/DemoApp.xcworkspace',
          name: 'ios/DemoApp',
          kind: 'workspace',
          schemes: ['DemoApp'],
        },
      ],
      destinations: [
        {
          id: 'platform=iOS Simulator,id=E2E-IP17-PRO',
          name: 'iPhone 17 Pro',
          platform: 'iOS Simulator',
          supported: true,
          booted: true,
        },
      ],
      metadataRequiresExecution: false,
      selection: {
        candidateId: 'ios/DemoApp.xcworkspace',
        schemeId: 'DemoApp',
        configuration: 'Debug',
        destinationId: 'platform=iOS Simulator,id=E2E-IP17-PRO',
        revision: 1,
      },
      operations: [
        {
          id: 'run-demo',
          action: 'run',
          status: 'cancelled',
          target: {
            candidateId: 'ios/DemoApp.xcworkspace',
            schemeId: 'DemoApp',
            configuration: 'Debug',
            destinationId: 'platform=iOS Simulator,id=E2E-IP17-PRO',
            revision: 1,
          },
          createdAt: FIXED_TIME + 3_000,
          updatedAt: FIXED_TIME + 4_000,
          outcome: {
            operationId: 'run-demo',
            status: 'cancelled',
            reason: 'Cancelled while waiting for the selected Simulator.',
            exitCode: null,
            diagnostics: [],
            testSummary: null,
            logArtifactId: 'apple-log:run-demo',
            outputTruncated: false,
          },
        },
        {
          id: 'test-demo',
          action: 'test',
          status: 'failed',
          target: {
            candidateId: 'ios/DemoApp.xcworkspace',
            schemeId: 'DemoApp',
            configuration: 'Debug',
            destinationId: 'platform=iOS Simulator,id=E2E-IP17-PRO',
            revision: 1,
          },
          createdAt: FIXED_TIME + 2_000,
          updatedAt: FIXED_TIME + 3_000,
          outcome: {
            operationId: 'test-demo',
            status: 'failed',
            reason: 'DemoAppTests failed with 1 failing test.',
            exitCode: 65,
            diagnostics: [],
            testSummary: { passed: 42, failed: 1, skipped: 2 },
            logArtifactId: 'apple-log:test-demo',
            outputTruncated: false,
          },
        },
        {
          id: 'build-demo',
          action: 'build',
          status: 'succeeded',
          target: {
            candidateId: 'ios/DemoApp.xcworkspace',
            schemeId: 'DemoApp',
            configuration: 'Debug',
            destinationId: 'platform=iOS Simulator,id=E2E-IP17-PRO',
            revision: 1,
          },
          createdAt: FIXED_TIME + 1_000,
          updatedAt: FIXED_TIME + 2_000,
          outcome: {
            operationId: 'build-demo',
            status: 'succeeded',
            exitCode: 0,
            diagnostics: [],
            testSummary: null,
            logArtifactId: 'apple-log:build-demo',
            outputTruncated: false,
          },
        },
      ],
      setupMessage: null,
    },
  },
  {
    id: 'sidebar-automation-fold',
    label: 'Sidebar automation fold',
    project: project('demo-automation-fold-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // One schedule with every kind of run: four waiting on the user (collapsed into one
    // row), one working, two failed (collated), and three that finished cleanly.
    // The regular thread comes first so it is the open one: a selected run would unfold its schedule.
    threads: [
      {
        id: 'demo-automation-fold-chat',
        title: 'A regular conversation',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME + 1,
        updatedAt: FIXED_TIME + 1,
      },
      ...(
        [
          ['wait-1', 'idle'],
          ['wait-2', 'idle'],
          ['wait-3', 'idle'],
          ['wait-4', 'idle'],
          ['working', 'running'],
          ['fail-1', 'error'],
          ['fail-2', 'error'],
          ['done-1', 'idle'],
          ['done-2', 'idle'],
          ['done-3', 'idle'],
        ] as const
      ).map(([suffix, status], index) => ({
        id: `demo-automation-fold-${suffix}`,
        title: 'Docs freshness',
        status,
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        automation: {
          scheduleId: 'demo-automation-fold-schedule',
          scheduleName: 'Docs freshness',
          triggeredAt: FIXED_TIME - index * 3_600_000,
        },
        createdAt: FIXED_TIME - index,
        updatedAt: FIXED_TIME - index,
      })),
    ],
    approvalRequests: ['wait-1', 'wait-2', 'wait-3', 'wait-4'].map((suffix) => ({
      id: `demo-automation-fold-approval-${suffix}`,
      threadId: `demo-automation-fold-${suffix}`,
      title: 'Run outside sandbox?',
      body: 'node scripts/check-docs.mjs',
      type: 'shell',
    })),
  },
  {
    id: 'sidebar-empty-project',
    label: 'Empty unopened project in the sidebar',
    project: project('demo-empty-active'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    // Keep a populated conversation open: filtering a blank composer intentionally
    // opens a new thread in the selected project, which would no longer be empty.
    threads: [
      {
        id: 'demo-empty-active-chat',
        title: 'Open project conversation',
        status: 'idle',
        messages: [
          {
            id: 'demo-empty-active-message',
            role: 'user',
            content: 'Keep this conversation open while browsing other projects.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    otherProjects: [
      { project: project('demo-empty-other', 'empty-project', '/demo/empty'), threads: [] },
    ],
  },
  {
    id: 'sidebar-other-projects',
    label: 'Sidebar listing threads of projects not opened yet',
    project: project('demo-other-projects-active', 'copse-demo', '/demo/copse'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      sidebarThreadGroup: 'status',
    },
    threadChanges: {
      'demo-other-projects-active-chat': { dirty: true },
      'demo-other-projects-docs-0': { dirty: false, unpushed: 2 },
    },
    // The open project has one thread; two more projects hold threads that are only
    // read in the background after startup, so their titles must still be listed.
    threads: [
      {
        id: 'demo-other-projects-active-chat',
        title: 'Open project thread',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        prRefs: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    otherProjects: [
      {
        project: project('demo-other-projects-docs', 'docs-site', '/demo/docs-site'),
        threads: ['Rewrite the install guide', 'Fix broken anchors'].map((title, index) => ({
          id: `demo-other-projects-docs-${String(index)}`,
          title,
          status: 'idle' as const,
          messages: [],
          messagesLoaded: false,
          prRefs: [],
          usage: { inputTokens: 0, outputTokens: 0 },
          createdAt: FIXED_TIME - 10 - index,
          updatedAt: FIXED_TIME - 10 - index,
        })),
      },
      {
        project: project('demo-other-projects-api', 'api-server', '/demo/api-server'),
        threads: [
          {
            id: 'demo-other-projects-api-0',
            title: 'Add pagination to the list endpoint',
            status: 'idle' as const,
            messages: [],
            messagesLoaded: false,
            prRefs: [
              {
                owner: 'acme',
                repo: 'api-server',
                number: 42,
                url: 'https://github.com/acme/api-server/pull/42',
              },
            ],
            usage: { inputTokens: 0, outputTokens: 0 },
            createdAt: FIXED_TIME - 20,
            updatedAt: FIXED_TIME - 20,
          },
        ],
      },
    ],
    pullRequests: [
      {
        owner: 'acme',
        repo: 'api-server',
        number: 42,
        url: 'https://github.com/acme/api-server/pull/42',
        title: 'Add pagination',
        state: 'OPEN',
        body: '',
        files: [],
        checks: 'success',
      },
    ],
  },
  {
    id: 'sidebar-background-project-running',
    label: 'Running agent in a collapsed project',
    project: project('demo-running-project', 'workbench', '/demo/workbench'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    threads: [
      {
        id: 'demo-running-thread',
        title: 'Finish the migration',
        status: 'running',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    otherProjects: [
      {
        project: project('demo-running-other', 'docs-site', '/demo/docs-site'),
        threads: [],
      },
    ],
  },
  {
    id: 'sidebar-thread-sort',
    label: 'Sidebar thread sort',
    project: project('demo-sidebar-sort-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // Two rows carry a trailing changes glyph, with very different title lengths,
    // so a grouped view's "· demo" owner labels can't hide a glyph that isn't
    // pinned to the row's trailing edge.
    threadChanges: {
      'demo-sidebar-sort-b': { dirty: false, unpushed: 2 },
      'demo-sidebar-sort-c': { dirty: true },
    },
    // Newest-prompted first, as the store keeps them: neither creation nor title order.
    threads: [
      {
        id: 'demo-sidebar-sort-b',
        title: 'Fix the flaky sandbox test',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 2,
        updatedAt: FIXED_TIME - 2,
      },
      {
        id: 'demo-sidebar-sort-c',
        title: 'Update onboarding copy',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 1,
        updatedAt: FIXED_TIME - 1,
      },
      {
        id: 'demo-sidebar-sort-a',
        title: 'Add a retry to uploads',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 3,
        updatedAt: FIXED_TIME - 3,
      },
      {
        id: 'demo-sidebar-sort-d',
        title: 'Refactor auth',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 4,
        updatedAt: FIXED_TIME - 4,
      },
      {
        id: 'demo-sidebar-sort-e',
        title: 'Run the schema migration',
        status: 'running',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 5,
        updatedAt: FIXED_TIME - 5,
      },
    ],
  },
  {
    id: 'sidebar-cleanup-ssh',
    label: 'Cleanup for SSH pull requests',
    project: {
      ...project('demo-cleanup-ssh', 'Remote widgets', '/srv/widgets'),
      sshHost: 'build-host',
    },
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      sshWorkspaceEnabled: true,
    },
    threads: ['open', 'closed'].map((state, index) => ({
      id: `ssh-cleanup-${state}`,
      title: state === 'open' ? 'Remote PR still open' : 'Remote PR completed',
      status: state === 'open' ? 'running' : 'idle',
      messages: [],
      messagesLoaded: false,
      prRefs: [
        {
          owner: 'acme',
          repo: 'widgets',
          number: index + 1,
          url: `https://github.com/acme/widgets/pull/${String(index + 1)}`,
        },
      ],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: FIXED_TIME - index,
      updatedAt: FIXED_TIME - index,
    })),
    pullRequests: [1, 2].map((number) => ({
      owner: 'acme',
      repo: 'widgets',
      number,
      url: `https://github.com/acme/widgets/pull/${String(number)}`,
      title: 'Remote change',
      state: number === 1 ? 'OPEN' : 'CLOSED',
      body: '',
      files: [],
      checks: 'success',
    })),
  },
  {
    id: 'sidebar-cleanup-after-pr',
    label: 'Cleanup after merged or closed PRs',
    project: project('demo-cleanup-project'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    threadChanges: {
      'cleanup-dirty': { dirty: true },
      'cleanup-unpushed': { dirty: false, unpushed: 2 },
      'cleanup-clean': { dirty: false },
    },
    threads: ['dirty', 'unpushed', 'clean'].map((state, index) => ({
      id: `cleanup-${state}`,
      title:
        state === 'dirty'
          ? 'New edits after merge'
          : state === 'unpushed'
            ? 'Unpushed follow-up'
            : 'Finished and clean',
      status: 'idle',
      messages: [],
      messagesLoaded: false,
      prRefs: [
        {
          owner: 'acme',
          repo: 'widgets',
          number: index + 1,
          url: `https://github.com/acme/widgets/pull/${String(index + 1)}`,
        },
      ],
      usage: { inputTokens: 0, outputTokens: 0 },
      createdAt: FIXED_TIME - index,
      updatedAt: FIXED_TIME - index,
    })),
    pullRequests: [1, 2, 3].map((number) => ({
      owner: 'acme',
      repo: 'widgets',
      number,
      url: `https://github.com/acme/widgets/pull/${String(number)}`,
      title: 'Previous change',
      state: number === 2 ? 'CLOSED' : 'MERGED',
      body: '',
      files: [],
      checks: 'success',
    })),
  },
  {
    id: 'sidebar-thread-changes',
    label: 'Sidebar changes glyph',
    project: project('demo-sidebar-changes-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // Two finished threads with unlanded work, one clean, one still running.
    threadChanges: {
      'demo-sidebar-changes-commits': { dirty: false, unpushed: 2 },
      'demo-sidebar-changes-dirty': { dirty: true },
      'demo-sidebar-changes-clean': { dirty: false },
    },
    threads: [
      {
        id: 'demo-sidebar-changes-clean',
        title: 'Update onboarding copy',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 1,
        updatedAt: FIXED_TIME - 1,
      },
      {
        id: 'demo-sidebar-changes-commits',
        title: 'Refactor auth',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 2,
        updatedAt: FIXED_TIME - 2,
      },
      {
        id: 'demo-sidebar-changes-dirty',
        title: 'Add a retry to uploads',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 3,
        updatedAt: FIXED_TIME - 3,
      },
      {
        id: 'demo-sidebar-changes-running',
        title: 'Run the schema migration',
        status: 'running',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 4,
        updatedAt: FIXED_TIME - 4,
      },
    ],
  },
  {
    id: 'activity-home',
    label: 'Activity home on a new thread',
    project: project('demo-activity-home-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // The first thread is the active one and is empty, so the chat pane is the
    // Activity home. The others give it something to list: one waiting on an
    // approval, two running, one that finished while the user was elsewhere.
    // A second project, so the strip lists projects at all (a lone one adds no card).
    otherProjects: [
      { project: project('demo-activity-other-docs', 'docs-site', '/demo/docs'), threads: [] },
    ],
    threads: [
      {
        id: 'demo-activity-home-new',
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      {
        id: 'demo-activity-home-refactor',
        title: 'Refactor auth',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 1,
        updatedAt: FIXED_TIME - 1,
      },
      {
        id: 'demo-activity-home-audit',
        title: 'Dependency audit',
        status: 'running',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 2,
        updatedAt: FIXED_TIME - 2,
      },
      {
        id: 'demo-activity-home-flaky',
        title: 'Fix the flaky sandbox test',
        status: 'running',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 3,
        updatedAt: FIXED_TIME - 3,
      },
      {
        id: 'demo-activity-home-copy',
        title: 'Update onboarding copy',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        unreadAt: FIXED_TIME - 60_000,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 4,
        updatedAt: FIXED_TIME - 4,
      },
    ],
    approvalRequests: [
      {
        id: 'demo-activity-home-approval',
        threadId: 'demo-activity-home-refactor',
        title: 'Run shell command?',
        body: "printf 'auth-check-passed\\n'",
        bodyAdvice: 'Auto-run for sandbox commands is disabled in Settings',
        bodyFooter: 'Allow running it once?',
        type: 'shell',
      },
    ],
  },
  {
    id: 'activity-home-many-projects',
    label: 'Activity home listing twelve projects',
    project: project('demo-activity-many-project'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    // Twelve projects overflow the strip, so it scrolls with an edge fade. Only the
    // open one has thread data, so the rest read "All clear" and sort by name.
    otherProjects: [
      'Atlas',
      'Billing API',
      'Cobalt',
      'Docs site',
      'Edge workers',
      'Flight deck',
      'Gateway',
      'Harbor',
      'Ingest',
      'Jupiter',
      'Kiln',
    ].map((name) => ({
      project: {
        id: `demo-activity-many-${name.toLowerCase().replace(/\W+/g, '-')}`,
        path: `/demo/${name}`,
        name,
      },
      threads: [],
    })),
    threads: [
      {
        id: 'demo-activity-many-new',
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      {
        id: 'demo-activity-many-refactor',
        title: 'Refactor auth',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 1,
        updatedAt: FIXED_TIME - 1,
      },
    ],
    approvalRequests: [
      {
        id: 'demo-activity-many-approval',
        threadId: 'demo-activity-many-refactor',
        title: 'Run shell command?',
        body: "printf 'auth-check-passed\\n'",
        type: 'shell',
      },
    ],
  },
  {
    id: 'activity-home-project-filter',
    label: 'Activity home after a project finishes waiting',
    project: project('demo-activity-home-filter-project'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    // A second project, so the strip lists projects at all (a lone one adds no card).
    otherProjects: [
      { project: project('demo-activity-other-docs', 'docs-site', '/demo/docs'), threads: [] },
    ],
    threads: [
      {
        id: 'demo-activity-filter-new',
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      {
        id: 'demo-activity-filter-refactor',
        title: 'Refactor auth',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        unreadAt: FIXED_TIME - 60_000,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 1,
        updatedAt: FIXED_TIME - 1,
      },
    ],
    approvalRequests: [
      {
        id: 'demo-activity-filter-approval',
        threadId: 'demo-activity-filter-refactor',
        title: 'Run shell command?',
        body: "printf 'auth-check-passed\\n'",
        type: 'shell',
      },
    ],
  },
  {
    id: 'activity-home-automation-fold',
    label: 'Activity home with automation runs folded',
    project: project('demo-activity-fold-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // The first thread is the empty active one. Beside a working thread and one
    // finished chat, a schedule has settled five clean runs and another three failed
    // ones: each folds into a single row instead of eight.
    threads: [
      {
        id: 'demo-activity-fold-new',
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      {
        id: 'demo-activity-fold-audit',
        title: 'Dependency audit',
        status: 'running',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 1,
        updatedAt: FIXED_TIME - 1,
      },
      {
        id: 'demo-activity-fold-copy',
        title: 'Update onboarding copy',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        unreadAt: FIXED_TIME - 60_000,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 2,
        updatedAt: FIXED_TIME - 2,
      },
      ...(
        [
          ['docs', 'Docs freshness', 'idle', 5],
          ['deps', 'Nightly dependency check', 'error', 3],
        ] as const
      ).flatMap(([schedule, name, status, count]) =>
        Array.from({ length: count }, (_, index) => ({
          id: `demo-activity-fold-${schedule}-${String(index)}`,
          title: name,
          status,
          messages: [],
          messagesLoaded: false,
          unreadAt: FIXED_TIME - (index + 2) * 3_600_000,
          usage: { inputTokens: 0, outputTokens: 0 },
          automation: {
            scheduleId: `demo-activity-fold-${schedule}`,
            scheduleName: name,
            triggeredAt: FIXED_TIME - (index + 2) * 3_600_000,
          },
          createdAt: FIXED_TIME - 10 - index,
          updatedAt: FIXED_TIME - 10 - index,
        })),
      ),
    ],
  },
  {
    id: 'activity-home-question',
    label: 'Activity home with a question waiting',
    project: project('demo-activity-home-question-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // The first thread is the active, empty one; the second is blocked on a question.
    threads: [
      {
        id: 'demo-activity-home-question-new',
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      {
        id: 'demo-activity-home-question-schema',
        title: 'Schema bump',
        status: 'idle',
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME - 1,
        updatedAt: FIXED_TIME - 1,
      },
    ],
    askUserRequests: [
      {
        id: 'demo-activity-home-question',
        threadId: 'demo-activity-home-question-schema',
        questions: [
          {
            question: 'Which migration order should the schema bump use?',
            options: ['Columns first', 'Backfill first'],
          },
          { question: 'Keep the old column until the next release?' },
        ],
      },
    ],
  },
  {
    id: 'activity-home-read-history',
    label: 'Activity home listing threads that finished before launch',
    project: project('demo-activity-history-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // The first thread is the empty active one. Everything else is idle, read, and
    // finished before this launch, so only the persisted write time puts it in
    // Recently finished. Times follow the real clock because the recency window
    // does; the last thread is older than the window and must stay out.
    threads: [
      {
        id: 'demo-activity-history-new',
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      ...(
        [
          ['refactor', 'Refactor auth', 'idle', 3_600_000 * 2],
          ['flaky', 'Fix the flaky sandbox test', 'error', 3_600_000 * 30],
          ['copy', 'Update onboarding copy', 'idle', 3_600_000 * 24 * 4],
          // Legacy-shaped: written before lastPromptAt existed, so it only has usage.
          ['legacy', 'Port the settings page', 'idle', 3_600_000 * 24 * 2],
          ['ancient', 'Rename the config keys', 'idle', 3_600_000 * 24 * 30],
        ] as const
      ).map(([slug, title, status, ago], index) => ({
        id: `demo-activity-history-${slug}`,
        title,
        status,
        messages: [],
        messagesLoaded: false,
        usage: { inputTokens: 1200, outputTokens: 300 },
        createdAt: Date.now() - ago - 60_000,
        updatedAt: Date.now() - ago,
        ...(slug === 'legacy' ? {} : { lastPromptAt: Date.now() - ago - 30_000 - index }),
      })),
    ],
  },
  {
    id: 'activity-home-final-response',
    label: 'Activity home showing the final response of finished threads',
    project: project('demo-activity-final-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // Both settled threads are metadata-only, as threads that ended before launch
    // are: the detail pane reads their last reply through threads.loadMessages.
    threads: [
      {
        id: 'demo-activity-final-new',
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      ...(
        [
          [
            'review',
            'Review open PRs',
            'idle',
            3_600_000,
            [
              'Reviewed the four open PRs.',
              '',
              '- **#3744** is ready to merge; CI is green.',
              '- **#3728** needs a rebase onto `main` before review.',
              '- **#3702** and **#3695** overlap; I left a comment suggesting #3695 lands first.',
              '',
              'Nothing else is waiting on you.',
            ].join('\n'),
          ],
          [
            'flaky',
            'Fix the flaky sandbox test',
            'error',
            3_600_000 * 3,
            'The retry wrapper is in place, but `pnpm test -- sandbox` still times out on the second run.',
          ],
        ] as const
      ).map(([slug, title, status, ago, reply], index): Thread => ({
        id: `demo-activity-final-${slug}`,
        title,
        status,
        messages: [
          {
            id: `demo-activity-final-${slug}-user`,
            role: 'user',
            content: title,
            toolCalls: [],
            createdAt: Date.now() - ago - 30_000,
          },
          {
            id: `demo-activity-final-${slug}-reply`,
            role: 'assistant',
            content: reply,
            toolCalls: [],
            createdAt: Date.now() - ago,
          },
        ],
        messagesLoaded: false,
        usage: { inputTokens: 1200, outputTokens: 300 },
        createdAt: Date.now() - ago - 60_000,
        updatedAt: Date.now() - ago,
        lastPromptAt: Date.now() - ago - 30_000 - index,
      })),
    ],
  },
  {
    id: 'activity-home-empty',
    label: 'Activity home with nothing to list',
    project: project('demo-activity-home-empty-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    // The first-run case: one empty thread and nothing running or waiting.
    threads: [
      {
        id: 'demo-activity-home-empty-new',
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'pr-relations',
    label: 'PR producing and related threads',
    project: project('demo-pr-relations', 'Widgets', '/demo/widgets'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      filesPaneOpen: true,
      rightPanelMode: 'prs',
      layout: {
        projectsPaneWidth: 220,
        filesPaneWidth: 660,
        filesPaneHeight: 360,
        fileTreeWidth: 220,
      },
    },
    threads: [
      {
        id: 'pr-producer',
        title: 'Implement widget',
        status: 'idle',
        messages: [],
        prProductions: [
          {
            pr: {
              owner: 'acme',
              repo: 'widgets',
              number: 42,
              url: 'https://github.com/acme/widgets/pull/42',
            },
            source: 'pr-create',
            eventId: 'demo-create-42',
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      {
        id: 'pr-reviewer',
        title: 'Review widget',
        status: 'idle',
        messages: [
          {
            id: 'review-refs',
            role: 'user',
            content:
              'Review https://github.com/acme/widgets/pull/42 and https://github.com/acme/widgets/pull/43',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        prRefs: [42, 43].map((number) => ({
          owner: 'acme',
          repo: 'widgets',
          number,
          url: `https://github.com/acme/widgets/pull/${String(number)}`,
        })),
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
      {
        id: 'pr-mentioned',
        title: 'Release planning',
        status: 'idle',
        messages: [
          {
            id: 'release-ref',
            role: 'user',
            content: 'Include https://github.com/acme/widgets/pull/42 in the release.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        prRefs: [
          {
            owner: 'acme',
            repo: 'widgets',
            number: 42,
            url: 'https://github.com/acme/widgets/pull/42',
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
    pullRequests: [42, 43].map((number) => ({
      owner: 'acme',
      repo: 'widgets',
      number,
      url: `https://github.com/acme/widgets/pull/${String(number)}`,
      title: number === 42 ? 'Add widget support' : 'Follow up on widget review',
      state: 'OPEN',
      body: '',
      files: [],
      checks: 'success',
    })),
  },
  {
    id: 'side-chats',
    label: 'Side chats beside the main thread',
    project: project('demo-side-chats', 'Widgets', '/demo/widgets'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      layout: {
        projectsPaneWidth: 240,
        filesPaneWidth: 680,
        filesPaneHeight: 360,
        fileTreeWidth: 180,
      },
    },
    threads: SIDE_CHATS_THREADS,
  },
  {
    id: 'side-chat-rich-markdown',
    label: 'A side chat reply with a diagram, a table and code',
    project: project('demo-side-chat-rich', 'Widgets', '/demo/widgets'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      layout: {
        projectsPaneWidth: 240,
        filesPaneWidth: 680,
        filesPaneHeight: 360,
        fileTreeWidth: 180,
      },
    },
    threads: SIDE_CHAT_RICH_THREADS,
  },
  {
    id: 'side-chats-restored',
    label: 'Side chats after an app restart',
    project: project('demo-side-chats-restored', 'Widgets', '/demo/widgets'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      layout: {
        projectsPaneWidth: 240,
        filesPaneWidth: 680,
        filesPaneHeight: 360,
        fileTreeWidth: 180,
      },
    },
    deferSideChatTranscripts: true,
    threads: SIDE_CHATS_THREADS,
  },
  {
    id: 'thread-context',
    changeStats: { additions: 42, deletions: 7 },
    label: 'The thread Context panel',
    project: project('demo-thread-context', 'Widgets', '/demo/widgets'),
    guardedYoloPhase: 'active',
    contextPermissions: {
      outsideReadPaths: ['/demo/notes'],
      browserOrigins: ['https://docs.example.com:443'],
      portBindingAllowed: true,
    },
    decisions: [
      {
        v: 1,
        type: 'decision',
        id: 'context-decision-1',
        at: FIXED_TIME - 60_000,
        kind: 'shell',
        actor: 'user',
        verdict: 'approved',
        subject: 'shell command (arguments omitted)',
        scope: 'external',
        remembered: true,
        threadId: SIDE_CHATS_MAIN_ID,
      },
      {
        v: 1,
        type: 'decision',
        id: 'context-decision-2',
        at: FIXED_TIME,
        kind: 'web',
        actor: 'user',
        verdict: 'denied',
        subject: 'https://example.net:443',
        scope: 'external',
        remembered: false,
        threadId: SIDE_CHATS_MAIN_ID,
      },
    ],
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      filesPaneOpen: true,
      rightPanelMode: 'context',
      threadReadAccess: [SIDE_CHATS_MAIN_ID],
      threadSendAccess: [SIDE_CHATS_MAIN_ID],
      threadSubthreadAccess: [SIDE_CHATS_MAIN_ID],
      webAllowedOrigins: ['https://example.org:443'],
      toolPermissionOverrides: { 'copse:run_shell': 'ask' },
      layout: {
        projectsPaneWidth: 240,
        filesPaneWidth: 680,
        filesPaneHeight: 360,
        fileTreeWidth: 180,
      },
    },
    threads: SIDE_CHATS_THREADS,
  },
  {
    id: 'thread-context-worktree',
    label: 'Context identifies a dedicated worktree and its branch',
    project: project('demo-context-worktree', 'Widgets', '/demo/widgets'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      filesPaneOpen: true,
      rightPanelMode: 'context',
    },
    threads: SIDE_CHATS_THREADS.map((thread) =>
      thread.id === SIDE_CHATS_MAIN_ID
        ? {
            ...thread,
            worktree: {
              path: '/demo/widgets/.copse/worktrees/mermaid-wait',
              branch: 'fix/mermaid-wait',
              baseBranch: 'main',
              baseCommit: '0000000000000000000000000000000000000000',
              createdAt: FIXED_TIME,
              seededFromDirtyProject: false,
            },
          }
        : thread,
    ),
  },
  {
    id: 'acp-subagent-visibility',
    label: "A coding agent's own background subagents show up live",
    project: project('demo-acp-subagents', 'Widgets', '/demo/widgets'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      filesPaneOpen: true,
      rightPanelMode: 'context',
      layout: {
        projectsPaneWidth: 240,
        filesPaneWidth: 680,
        filesPaneHeight: 360,
        fileTreeWidth: 180,
      },
    },
    threads: [
      {
        id: 'acp-subagents-main',
        title: 'Add blockviz to Copse',
        status: 'running',
        model: 'acp:claude-acp#sonnet',
        messages: [
          {
            id: 'acp-subagents-user',
            role: 'user',
            content: 'Explore how to add the blockviz panel.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
          {
            id: 'acp-subagents-assistant',
            role: 'assistant',
            content: 'All three exploration agents are running in the background.',
            toolCalls: [
              // An external ACP agent's own subagent dispatch (Claude Code's
              // `Agent` tool): no `subagent` session, just this one tool call.
              {
                id: 'acp-agent-panel',
                name: 'Agent',
                kind: 'think',
                title: 'Panel/view registration and local content serving',
                args: { subagent_type: 'Explore', prompt: 'Find the panel registry' },
                status: 'running',
                result: null,
              },
              {
                id: 'acp-agent-filetree',
                name: 'Agent',
                kind: 'think',
                title: 'Local file-tree reading utilities',
                args: { subagent_type: 'Explore', prompt: 'Find reusable file-walking utilities' },
                status: 'running',
                result: null,
              },
              {
                id: 'acp-agent-rust',
                name: 'Agent',
                kind: 'think',
                title: 'Servo sidecar and Rust toolchain precedent',
                args: {
                  subagent_type: 'Investigate',
                  prompt: 'Check for an existing Rust toolchain',
                },
                status: 'done',
                result: 'No Rust toolchain found in the repo.',
              },
            ],
            createdAt: FIXED_TIME + 1_000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME + 1_000,
      },
    ],
  },
  {
    id: 'side-chat-approval',
    label: 'A side chat asks for approval over its parent thread',
    project: project('demo-side-chat-approval', 'Widgets', '/demo/widgets'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      layout: {
        projectsPaneWidth: 240,
        filesPaneWidth: 680,
        filesPaneHeight: 360,
        fileTreeWidth: 180,
      },
    },
    threads: SIDE_CHATS_THREADS,
    approvalRequests: [
      {
        id: 'demo-side-chat-approval-request',
        threadId: 'sc-side-1',
        title: 'Run outside sandbox?',
        body: 'pnpm exec wdio run wdio.e2e.conf.ts --spec tests/e2e/mermaid.e2e.ts',
        bodyFooter: 'Allow running it once outside the sandbox?',
        type: 'shell',
      },
    ],
  },
  {
    id: 'chat-layout-styling',
    label: 'Chat layout styling',
    project: project('demo-chat-layout-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
    },
    threads: [
      {
        id: 'demo-chat-layout-thread',
        title: 'Chat layout styling',
        status: 'idle',
        messages: [
          {
            id: 'demo-chat-layout-user',
            role: 'user',
            content: 'Check the pane dividers and conversation gradient.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
          {
            id: 'demo-chat-layout-assistant',
            role: 'assistant',
            content: 'The deterministic browser fixture is ready for layout measurement.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  conciseThreadScenario(
    'concise-thread',
    'Concise thread view for a capable model',
    'claude-opus-5-5',
  ),
  conciseThreadScenario(
    'concise-thread-multi',
    'Concise thread view across several turns',
    'claude-opus-5-5',
    { multiTurn: true },
  ),
  conciseThreadScenario(
    'concise-thread-multi-working',
    'Concise thread view with finished turns and a live one',
    'claude-opus-5-5',
    { multiTurn: true, live: true },
  ),
  conciseThreadScenario(
    'concise-thread-full',
    'Full thread view for a model below the concise gate',
    'gpt-4o',
  ),
  {
    id: 'openai-host-pr',
    label: 'OpenAI host PR creation result',
    project: project('demo-openai-recovery-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: 'remote-agent:openai#gpt-6.1-sol',
    },
    threads: [
      {
        id: 'demo-openai-recovery-thread',
        title: 'Create a PR from hosted changes',
        status: 'idle',
        model: 'remote-agent:openai#gpt-6.1-sol',
        messages: [
          {
            id: 'recovery-user',
            role: 'user',
            content: 'Can we PR this?',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
          {
            id: 'recovery-assistant',
            role: 'assistant',
            content:
              'Changes imported. Done: Created draft PR https://github.com/example/project/pull/42',
            toolCalls: [
              {
                id: 'openai-publish-turn-push',
                name: 'gh_push',
                args: {},
                status: 'done',
                result: 'Done: Pushed feature/mcp-apps to origin. Existing PR updated.',
              },
              {
                id: 'openai-publish-turn-call',
                name: 'gh_pr_create',
                args: {
                  title: 'docs: MCP Apps support plan',
                  body: 'Document the implementation plan.',
                  draft: true,
                },
                status: 'done',
                result: 'Done: Created draft PR https://github.com/example/project/pull/42',
              },
            ],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'openai-cancellation-recovery',
    label: 'OpenAI confirmed cancellation with interrupted recovery',
    project: project('demo-openai-recovery-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      model: 'remote-agent:openai#gpt-6.1-sol',
    },
    threads: [
      {
        id: 'demo-openai-recovery-thread',
        title: 'Stopped hosted task',
        status: 'idle',
        model: 'remote-agent:openai#gpt-6.1-sol',
        messages: [
          {
            id: 'recovery-user',
            role: 'user',
            content: 'Run the public repository tests and report the result.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
          {
            id: 'recovery-assistant',
            role: 'assistant',
            content:
              '> An error occurred: OpenAI cancellation was confirmed, but output, usage, or artifacts could not be recovered. Session sess_demo remains linked; resend the previous message to recover it before starting another task.',
            toolCalls: [],
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  ...BRIDGED_TOOL_SCENARIOS,
  conciseThreadScenario(
    'concise-thread-working',
    'Concise thread view while a capable model works',
    'claude-opus-5-5',
    { live: true },
  ),
  conciseThreadScenario(
    'concise-thread-disabled',
    'Full thread view for a capable model while Concise threads is off',
    'claude-opus-5-5',
    { enabled: false },
  ),
  {
    id: 'roadmap-chat-min-width',
    label: 'Roadmap side panel minimum chat width',
    project: project('demo-roadmap-chat-min-width-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      layout: { filesPaneWidth: 4000 },
    },
    threads: [
      {
        id: 'demo-roadmap-chat-min-width-thread',
        title: 'Roadmap layout bounds',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'chatgpt-plan-settings',
    label: 'ChatGPT plan onboarding and account options',
    project: project('demo-chatgpt-plan-project'),
    settings: { onboardingCompleted: true, theme: 'dark', uiTintStrength: 'off' },
    chatGptPlan: {
      activeClientId: 'demo-plan-account',
      accounts: [
        {
          clientId: 'demo-plan-account',
          label: 'you@example.com',
          connected: true,
          planEnabled: true,
        },
      ],
    },
    threads: [
      {
        id: 'demo-chatgpt-plan-thread',
        title: 'ChatGPT plan',
        model: 'chatgpt-plan:demo-plan-account#gpt-5.6-luna',
        status: 'idle',
        messages: [
          {
            id: 'plan-limit',
            role: 'assistant',
            toolCalls: [],
            content:
              '> [!CAUTION]\n> ChatGPT plan usage limit reached. Review your plan or Copse’s allowance.\n>\n> [Manage usage](https://chatgpt.com/settings/usage)',
            createdAt: FIXED_TIME,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: FIXED_TIME,
        updatedAt: FIXED_TIME,
      },
    ],
  },
  {
    id: 'chatgpt-plan-expired',
    label: 'ChatGPT plan whose sign-in has expired',
    project: project('demo-chatgpt-plan-project'),
    settings: {
      onboardingCompleted: true,
      theme: 'dark',
      uiTintStrength: 'off',
      chatGptPlanWelcomeSeen: true,
    },
    chatGptPlan: {
      activeClientId: 'demo-plan-account',
      accounts: [
        {
          clientId: 'demo-plan-account',
          label: 'you@example.com',
          connected: true,
          planEnabled: true,
        },
      ],
    },
    chatGptPlanRefreshFailure: {
      error:
        "Error invoking remote method 'chat-gpt-plan:refresh-account': Error: ChatGPT sign-in expired. Reconnect this account.",
      status: {
        activeClientId: 'demo-plan-account',
        accounts: [
          {
            clientId: 'demo-plan-account',
            label: 'you@example.com',
            connected: false,
            planEnabled: false,
          },
        ],
      },
    },
    threads: [],
  },
  // Authored states for the copse.dev feature tour (see demo-site-tour.ts).
  ...SITE_TOUR_SCENARIOS,
  // Concise thread view in each state a thread can be in (see demo-concise-states.ts).
  ...CONCISE_STATE_SCENARIOS,
  ...(['read', 'send', 'orchestrate'] as const).map((access) =>
    approvalRiskScenario(`approval-thread-${access}`, {
      id: `thread-${access}`,
      type: 'mcp',
      ...threadAccessApproval(access),
    }),
  ),
  ...[undefined, '0123456789abcdef0123456789abcdef01234567'].map((sha) =>
    approvalRiskScenario(sha ? 'approval-git-push-lease' : 'approval-git-push', {
      id: 'git-push',
      type: 'mcp',
      ...gitPushApproval('copse/friendly-action-names-213c32', sha),
    }),
  ),
  {
    ...approvalRiskScenario('approval-project-preview', {
      id: 'preview-port',
      type: 'shell',
      ...projectPortBindingApproval('/home/mira/harbor-board', 'npm run dev'),
    }),
    project: project(
      'demo-approval-project-preview-project',
      'Harbor Board',
      '/home/mira/harbor-board',
    ),
  },
  // The read-outside prompt for a sibling checkout: the chat grant is the
  // primary action, keeping the folder for the project an unticked box.
  approvalRiskScenario('approval-read-outside-folder', {
    id: 'read-outside-folder',
    title: 'Allow read access outside of the project?',
    body: 'rg --files ~/code/harbor-api',
    bodyAdvice:
      'The agent requests read access to this path for this thread:\n• ~/code/harbor-api\n\n⚠️ A listed directory can contain sensitive files. Approving it also covers files nested inside it.',
    bodyFooter: KEEP_FOR_PROJECT_READ_FOOTER,
    type: 'shell',
    collapseDetails: true,
    approveLabel: 'Allow reads for this chat',
    approveOnceLabel: 'Approve this command',
    allowTurnTreeLease: true,
    turnTreeLeaseLabel: keepForProjectReadLabel(1),
    turnTreeLeaseDefault: false,
    turnTreeLeaseSubject: 'project-read:/home/mira/code/harbor-api',
  }),
  approvalRiskScenario('approval-port-binding', {
    id: 'port-binding-pending',
    threadId: 'demo-approval-port-binding-thread',
    title: 'Allow this project to bind a local port?',
    body: 'npm run dev',
    bodyAdvice:
      'The agent wants to start a long-running background task that binds a loopback port and stays alive across turns:\n\nProject: /workspace/copse',
    type: 'shell',
    allowRemember: true,
    rememberLabel: 'Always allow local port binding in this project',
  }),
  approvalRiskScenario('approval-automation-preparation', {
    id: 'automation-preparation',
    title: 'Prepare this worktree?',
    type: 'shell',
    body: "Install dependencies:\n'corepack' 'pnpm@10.34.5' 'install' '--frozen-lockfile' '--ignore-scripts' '--prod=false'\nProject setup:\n'node' 'scripts/prepare-native-artifacts.mts'",
    bodyAdvice:
      'Install locked dependencies with lifecycle scripts disabled. Project setup executes repository code.',
    bodyFooter:
      'Network: allowed during preparation; checks stay offline. Writes are limited to this project and Copse-managed caches.\nRemembering permits this exact preparation plan and network scope in future runs of this automation. Changed inputs require approval again.',
    allowRemember: true,
    rememberLabel: 'Remember for this automation (“Morning caretaker”)',
    rememberDefault: true,
    rememberSubject: 'project/schedule/preparation-plan',
  }),
  approvalRiskScenario('approval-web-url', {
    id: 'web-url',
    title: 'Allow web origin?',
    type: 'web',
    ...webApprovalDetails(
      'https://example.com:443',
      'https://example.com/docs?topic=approvals',
      true,
    ),
    allowRemember: true,
    rememberLabel: 'Always allow https://example.com:443',
    approveLabel: 'Allow request',
  }),
  approvalRiskScenario('approval-browser-url', {
    id: 'browser-url',
    title: 'Allow browser navigation?',
    type: 'mcp',
    ...browserApprovalDetails(
      'https://example.com:443',
      'https://example.com/docs?topic=approvals',
      true,
    ),
    allowRemember: true,
    rememberLabel: 'Always allow https://example.com:443',
    approveLabel: 'Allow navigation',
  }),
  approvalRiskScenario('approval-provider-url', {
    id: 'provider-url',
    title: 'Allow model provider host?',
    type: 'web',
    ...providerApprovalDetails('api.example.com', 'https://api.example.com/v1'),
    allowRemember: false,
    approveLabel: 'Always allow host',
  }),
  approvalRiskScenario('approval-desktop-app', {
    id: 'desktop-app',
    type: 'mcp',
    ...desktopAppApproval({
      bundleId: 'com.apple.Notes',
      action: 'read its window contents',
      allowRemember: true,
      threadScoped: true,
    }),
  }),
  approvalRiskScenario('approval-desktop-finder', {
    id: 'desktop-finder',
    type: 'mcp',
    ...desktopAppApproval({
      bundleId: 'com.apple.finder',
      action: 'activate element e12',
      caution:
        'Finder can open scripts and apps, including ones the agent wrote, and they run outside the shell permission gate.',
      allowRemember: true,
      threadScoped: true,
    }),
  }),
]
