import { randomUUID } from 'node:crypto'
import { captureExplainerPreview } from '../explainer-preview.ts'
import {
  createExplainerPreviews,
  explainerInput,
  explainerPublishInput,
  prepareExplainer,
  renderExplainerHtml,
} from '../explainer.ts'
/**
 * Bundled, in-process MCP server(s) that ship with Copse so features "just work"
 * with zero user configuration — no subprocess, port, or network. Each server is
 * linked to its client over an in-memory transport and connected by the MCP
 * registry exactly like an external server, so its tool results flow through the
 * same flatten / UI-resource extraction path.
 *
 * This hosts the canvas: `preview_explainer` returns scene images;
 * `render_html_artefact` and `render_explainer` return a `text/html` MCP-UI resource for the host to render as a sandboxed
 * artefact. Gated by the `copse.mcp-ui-canvas` first-party plugin's `mcp-ui-canvas`
 * capability (the connect site in `mcp-registry.ts` reads
 * `isCapabilityActive('mcp-ui-canvas')`).
 */
import { errorMessage } from '@shared/errors.ts'
import { findPreviewBlockedLoads, type PreviewBlockedLoad } from '@shared/preview-csp.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { z } from 'zod'
import { requireAgentExecutionRoot } from '../execution-root.ts'
import { resolvePathWithinRoot } from '../workspace.ts'
import { UI_RESOURCE_SOURCE_PATH_META } from './mcp-schema.ts'

const MAX_ARTEFACT_BYTES = 512 * 1024

/**
 * Resolve the HTML to render from either an inline string or a workspace file
 * path. Reading from a written file is preferred — it keeps the artefact as a
 * real, editable, versioned file rather than an inline blob. Path access is
 * confined to the agent's execution root (the turn's worktree when one is
 * active, not the renderer-selected shared checkout — see #1724) by
 * `resolvePathWithinRoot`.
 */
async function resolveArtefactHtml(input: {
  html?: string | undefined
  path?: string | undefined
  title?: string | undefined
}): Promise<{ html: string; title: string; sourcePath?: string }> {
  if (input.path) {
    const abs = await resolvePathWithinRoot(input.path, requireAgentExecutionRoot()) // throws if outside the root
    let raw: string
    try {
      raw = await readFile(abs, 'utf8')
    } catch {
      throw new Error(`Could not read artefact file: ${input.path}`)
    }
    if (!raw.trim()) throw new Error(`Artefact file is empty: ${input.path}`)
    if (Buffer.byteLength(raw, 'utf8') > MAX_ARTEFACT_BYTES) {
      throw new Error(`Artefact file is too large (max 512 KB): ${input.path}`)
    }
    const fallbackTitle = basename(input.path).replace(/\.[^.]+$/, '')
    // The path travels with the artefact so the canvas store can reopen the
    // living file after a restart instead of the snapshot it took at render
    // time — the point of preferring `path` over inline `html`.
    return { html: raw, title: input.title ?? fallbackTitle, sourcePath: abs }
  }
  if (input.html) {
    return { html: input.html, title: input.title ?? 'artefact' }
  }
  throw new Error('Provide either `path` (a workspace HTML file, preferred) or inline `html`.')
}

/** Loads named in the notice; the rest are counted. */
const MAX_LISTED_BLOCKED_LOADS = 8

/** Longest URL the notice repeats; longer ones are cut with an ellipsis. */
const MAX_NOTICE_URL_CHARS = 200

/**
 * The page's own URL text, made safe to repeat in one notice line: control
 * characters and whitespace runs (an attribute value may span lines) collapse
 * to one space, so a crafted `src` cannot add lines that look like more
 * entries, and a huge one cannot fill the tool result.
 */
function noticeUrl(url: string): string {
  const oneLine = url.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ').trim()
  return oneLine.length > MAX_NOTICE_URL_CHARS
    ? `${oneLine.slice(0, MAX_NOTICE_URL_CHARS)}…`
    : oneLine
}

/**
 * Tell the agent which of its page's scripts and stylesheets the canvas CSP
 * refuses. Without this a CDN library (Chart.js, Tailwind, a web font) just
 * never loads, the page renders blank or unstyled, and the tool still reports
 * success. Null when the page loads nothing external.
 */
function blockedLoadsNotice(loads: readonly PreviewBlockedLoad[]): string | null {
  if (loads.length === 0) return null
  const listed = loads
    .slice(0, MAX_LISTED_BLOCKED_LOADS)
    .map((load) => `- ${load.kind}: ${noticeUrl(load.url)}`)
  const unlisted = loads.length - listed.length
  if (unlisted > 0) listed.push(`- and ${String(unlisted)} more`)
  return [
    'The canvas blocked these because it only runs scripts and styles written inline in the page:',
    ...listed,
    'Inline that code in <script> and <style> elements, or build the page without it, then render again.',
  ].join('\n')
}

/** Stable name for the bundled canvas server (shown in Settings → MCP servers). */
export const CANVAS_SERVER_NAME = 'copse-canvas'

/** A bundled server plus the client wired to talk to it over an in-memory pair. */
export interface BundledMcpServer {
  name: string
  server: McpServer
  client: Client
}

interface BundledMcpOptions {
  animatedExplainersEnabled?: boolean
  signal?: AbortSignal
}

function buildCanvasServer(options: BundledMcpOptions): { name: string; server: McpServer } {
  const server = new McpServer({ name: CANVAS_SERVER_NAME, version: '0.1.0' }, { capabilities: {} })

  server.registerTool(
    'render_html_artefact',
    {
      title: 'Render HTML artefact',
      description:
        'Render a self-contained HTML document as a live, sandboxed artefact in the canvas ' +
        '(Browser pane). Use for demos, charts, dashboards, and small interactive UIs. Prefer ' +
        'writing the HTML to a file in the workspace and passing its `path` (the artefact stays a ' +
        'real, editable, versioned file) — or pass inline `html`. The document runs fully isolated ' +
        "with no access to the user's machine, files, or network beyond what it loads itself; " +
        'include all CSS/JS inline.',
      inputSchema: {
        title: z.string().max(200).optional().describe('Short title for the artefact tab.'),
        path: z
          .string()
          .max(1024)
          .optional()
          .describe(
            'Preferred: workspace-relative path to an HTML file to render (write it first with ' +
              'write_file). Use instead of `html`.',
          ),
        html: z
          .string()
          .max(512 * 1024)
          .optional()
          .describe('Inline, complete HTML document. Alternative to `path`.'),
      },
      // Rendering into the sandbox does not modify the host; no approval needed.
      annotations: { readOnlyHint: true },
    },
    async ({ title, html, path }) => {
      let resolved: { html: string; title: string; sourcePath?: string }
      try {
        resolved = await resolveArtefactHtml({ html, path, title })
      } catch (err) {
        return {
          content: [{ type: 'text', text: errorMessage(err) }],
          isError: true,
        }
      }
      const slug =
        resolved.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'artefact'
      const blocked = blockedLoadsNotice(findPreviewBlockedLoads(resolved.html))
      return {
        content: [
          {
            type: 'resource',
            resource: {
              uri: `ui://canvas/${slug}`,
              mimeType: 'text/html',
              text: resolved.html,
              ...(resolved.sourcePath
                ? { _meta: { [UI_RESOURCE_SOURCE_PATH_META]: resolved.sourcePath } }
                : {}),
            },
          },
          {
            type: 'text',
            text:
              `Rendered "${resolved.title}" in the canvas — it is now visible to the user in the ` +
              `Browser pane. The canvas is a live sandboxed preview, not a browser_* tab, so ` +
              `browser_snapshot / browser_screenshot can't target it (they drive a different ` +
              `browser). To capture it, open the page via its dev-server URL with browser_navigate ` +
              `first; otherwise just tell the user it is displayed.`,
          },
          ...(blocked ? [{ type: 'text' as const, text: blocked }] : []),
        ],
      }
    },
  )

  if (options.animatedExplainersEnabled !== true) return { name: CANVAS_SERVER_NAME, server }

  const previews = createExplainerPreviews()
  server.registerTool(
    'preview_explainer',
    {
      title: 'Preview animated explanation',
      description:
        'Preview an original animated explanation. Prefer beats plus drawing: invent the art direction and Canvas drawing function; Copse supplies the player, timings, title, captions, transcript and inline sizing. No HTML, files, browser tools or extra key. Returns one image strip per beat, with early movement, mid-transition and outcome frames, plus a previewId. Checks runtime, changing artwork and repeatable seeking. Inspect every strip for clarity, text collisions and factual meaning; revise and preview again when needed. Publish with render_explainer using only previewId. Existing objects/scenes and legacy stories remain supported.',
      inputSchema: explainerInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input, extra) => {
      try {
        const html = await renderExplainerHtml(input)
        const images = await captureExplainerPreview(html, extra.signal)
        extra.signal.throwIfAborted()
        const story = prepareExplainer(input)
        const previewId = previews.record(html, story)
        return {
          content: [
            {
              type: 'text',
              text: `Preview ID: ${previewId}. ${story.drawing ? 'Each image is one beat: early movement, mid-transition, then outcome from left to right. Runtime, changing artwork and repeatable seeking checks passed.' : 'These are actual end-of-scene frames, in order.'} Inspect every frame for readable labels, overlaps, continuity and factual meaning. Does the visible change prove the narration? If anything is wrong, revise and preview again. Otherwise call render_explainer with only this previewId; the exact reviewed artifact is retained. Nothing is embedded yet.`,
            },
            ...images.map((data) => ({ type: 'image' as const, data, mimeType: 'image/png' })),
          ],
        }
      } catch (err) {
        return { content: [{ type: 'text', text: errorMessage(err) }], isError: true }
      }
    },
  )

  server.registerTool(
    'render_explainer',
    {
      title: 'Create animated explanation',
      description:
        'Publish the exact reviewed animation inline in this conversation. Review the preview yourself and publish automatically; do not ask for user review or approval unless they explicitly requested that step. After inspecting preview_explainer images, send only previewId; do not repeat the drawing code. Changes require a new preview. Follow-ups create a revised card and retain earlier cards. Shared Play/Pause/Replay, seeking, captions, transcript and saved playback. Silent; no speech service or MP4 export. Complete story arguments remain accepted for compatibility, with a matching previewId for composed or custom drawings.',
      inputSchema: explainerPublishInput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (input) => {
      try {
        const reviewed = Object.keys(input).every((key) => key === 'previewId')
          ? previews.get(input.previewId)
          : undefined
        const story = reviewed?.story ?? prepareExplainer(input)
        const html = reviewed?.html ?? (await renderExplainerHtml(input))
        if (!reviewed && story.version !== 1) previews.assertReviewed(input.previewId, html)
        const slug =
          story.title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '') || 'explainer'
        // Canvas keys by title. A unique resource tail preserves earlier cards
        // when a follow-up revises the same story with the same human title.
        const uri = `ui://canvas/explainer-${slug}-${randomUUID().slice(0, 8)}`
        return {
          content: [
            { type: 'resource', resource: { uri, mimeType: 'text/html', text: html } },
            {
              type: 'text',
              text: `Created “${story.title}” as a playable, captioned explainer in the conversation. Narration: ${story.beats.map((beat) => beat.caption).join(' ')} Grounding: ${story.source}`,
            },
          ],
        }
      } catch (err) {
        return { content: [{ type: 'text', text: errorMessage(err) }], isError: true }
      }
    },
  )

  return { name: CANVAS_SERVER_NAME, server }
}

/** Factories for every bundled server, so callers connect them uniformly. */
const BUNDLED_SERVER_FACTORIES: ReadonlyArray<
  (options: BundledMcpOptions) => { name: string; server: McpServer }
> = [buildCanvasServer]

/**
 * Instantiate the bundled servers and connect each to its own in-memory client.
 * The caller (MCP registry) lists/registers the client's tools and owns closing
 * the client. Returns [] on any wiring failure so a bundled-server bug can't take
 * down the rest of MCP loading. Cancellation closes all partial wiring before
 * returning; the caller retains the admission signal and its cancellation reason.
 */
export async function createBundledMcpServers(
  options: BundledMcpOptions = {},
): Promise<BundledMcpServer[]> {
  const out: BundledMcpServer[] = []
  for (const factory of BUNDLED_SERVER_FACTORIES) {
    const { name, server } = factory(options)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'copse-panel', version: '0.1.0' }, { capabilities: {} })
    try {
      options.signal?.throwIfAborted()
      await server.connect(serverTransport)
      await client.connect(clientTransport, options.signal ? { signal: options.signal } : undefined)
      options.signal?.throwIfAborted()
      out.push({ name, server, client })
    } catch (err) {
      console.error('[MCP] Failed to start bundled server:', err)
      await client.close().catch(() => {})
      await server.close().catch(() => {})
      if (options.signal?.aborted) {
        await Promise.allSettled(
          out.flatMap((entry) => [entry.client.close(), entry.server.close()]),
        )
        return []
      }
    }
  }
  return out
}
