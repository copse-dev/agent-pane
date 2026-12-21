import { planToolBlockReason } from './thread-plan-context.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { z } from 'zod'
import {
  modelFacingInputSchema,
  TOOL_SCHEMA_DIALECTS,
  type ToolSchemaDialect,
  type ToolSchemaSource,
} from './tool-input-schema.ts'
import { isElectronAppPackaged } from './electron-app-runtime.ts'
import type {
  ToolDefinition,
  LLMTool,
  ToolExecuteResult,
  ToolProvenance,
  VisualEvidenceDraft,
} from '@shared/types'
import { normalizeToolExecuteResult, type ToolResultImage } from '@shared/types'
import { wrapExternalContent } from '@copse/agent/external-content.ts'
import { errorMessage } from '@shared/errors.ts'
import { formatSystemReminder } from '@copse/agent/hooks/inject-context.ts'
import { markTurnExternalIngestion } from './security/turn-taint.ts'
import {
  getReadonlyToolBlockReason,
  isToolAllowedInReadonlyMode,
} from '@shared/tools/readonly-tools.ts'
import { toolPermissionDeniedMessage, type PermissionCheck } from './security/permission-policy.ts'
import { isAgentRunReadonly } from './agent-run-readonly.ts'
import { getMcpToolMeta } from './mcp/mcp-registry.ts'
import { expectRecord } from '@shared/unknown-value.ts'
import { isRecord } from '@copse/std/unknown-value.ts'
import { describeToolArgError } from './tool-arg-error.ts'
import { coerceStringlyTypedToolArgs } from '@copse/agent/parse-text-tool-calls.ts'
import { clampNumericRangeArgs, describeClampRepair } from './tool-arg-repair.ts'
import { getThreadExecutionContext, isThreadCheckoutDeferred } from './thread-execution-context.ts'
import { isActiveSshWorkspace } from './ssh-workspace/execution-target.ts'
import { isExecutionRootWatched, watchExecutionRootSoon } from './search/execution-root-watcher.ts'
import {
  CACHEABLE_TOOLS,
  getCachedToolResult,
  invalidateThreadToolCache,
  setCachedToolResult,
  type ToolCacheIdentity,
} from './search/tool-result-cache.ts'

type BeforePermissionPolicy = (effectiveArgs: unknown) => Promise<void>
type PermissionGateFn = (
  check: PermissionCheck,
  signal?: AbortSignal,
  beforePolicy?: BeforePermissionPolicy,
) => Promise<boolean>

interface RegisteredTool {
  name: string
  description: string
  parameters: z.ZodType
  rawParameters?: Record<string, unknown>
  parse: (rawArgs: unknown) => unknown
  execute: (args: unknown, signal: AbortSignal) => ToolExecuteResult | Promise<ToolExecuteResult>
  provenance: ToolProvenance
  clampNumericRangeArgs: boolean
}

/** A registered tool as one model-facing export carries it. */
interface ModelFacingTool {
  name: string
  description: string
  schema: Record<string, unknown>
}

/**
 * Refuse a first-party tool no agent could list (#4142). Its schema is Copse's
 * own code, so a bad one is a bug to fix where it is written: throwing here
 * makes the tool's first test fail rather than letting every agent quietly lose
 * it, or, in Claude's case, every other Copse tool with it.
 */
function assertAgentInputSchemas(tool: ToolSchemaSource & { name: string }): void {
  for (const dialect of TOOL_SCHEMA_DIALECTS) {
    const facing = modelFacingInputSchema(tool, dialect)
    if (!('problem' in facing)) continue
    throw new Error(
      `Tool "${tool.name}" can't be offered to agents: ${facing.problem} (${dialect}). ` +
        'Give it z.object() parameters, or advertise a flat object schema as its ' +
        'rawParameters (objectEnvelopeOf in tool-input-schema.ts derives one from a union).',
    )
  }
}

export interface ToolCatalogDescriptor {
  name: string
  description: string
}

type DeferredCheckoutModule = typeof import('./deferred-worktree.ts')
let deferredCheckoutModule: DeferredCheckoutModule | null = null

/** Loaded on first use, like the permission gate: most turns never defer. */
async function loadDeferredCheckout(): Promise<DeferredCheckoutModule> {
  deferredCheckoutModule ??= await import('./deferred-worktree.ts')
  return deferredCheckoutModule
}

let permissionGateOverride: PermissionGateFn | null = null
let permissionGateDefault: PermissionGateFn | null = null

async function ensurePermitted(
  check: PermissionCheck,
  signal: AbortSignal,
  beforePolicy?: BeforePermissionPolicy,
): Promise<boolean> {
  if (permissionGateOverride) {
    const permitted = await permissionGateOverride(check, signal)
    if (permitted) await beforePolicy?.(check.args)
    return permitted
  }
  if (!permissionGateDefault) {
    const mod = await import('./security/permission-gate.ts')
    permissionGateDefault = mod.ensureToolPermitted
  }
  return permissionGateDefault(check, signal, beforePolicy)
}

/** Test hook — bypasses the real permission gate (and its Electron deps). */
export function setPermissionGateForTests(fn: PermissionGateFn | null): void {
  permissionGateOverride = fn
}

/**
 * Append Copse-authored system-reminder blocks — the clamp note and a hook's
 * current-turn injected context (H2) — to a tool result, keeping the result's
 * structured shape (edit stats) intact. A blank line precedes each block. The
 * block lengths ride along as display metadata so the transcript can set
 * exactly these blocks apart from the tool's own output; the text the model
 * reads is the same either way.
 */
function appendSystemReminders(
  result: ToolExecuteResult,
  blocks: readonly string[],
): ToolExecuteResult {
  const suffix = blocks.map((block) => `\n\n${block}`).join('')
  const appendedReminderLengths = blocks.map((block) => block.length)
  if (typeof result === 'string') return { result: `${result}${suffix}`, appendedReminderLengths }
  return { ...result, result: `${result.result}${suffix}`, appendedReminderLengths }
}

/** Wrap a result's textual part in the external-content envelope, keeping structured fields. */
function wrapProvenance(name: string, result: ToolExecuteResult): ToolExecuteResult {
  if (typeof result === 'string') return wrapExternalContent(name, result)
  return { ...result, result: wrapExternalContent(name, result.result) }
}

/**
 * What an external tool's thrown error becomes. Its message can carry the same
 * outside text as a result (an MCP server's error content, a remote response),
 * and the agent loop hands it to the model as the tool result, so it gets the
 * same envelope and marks the turn the same way.
 */
function externalToolError(name: string, error: unknown): Error {
  markTurnExternalIngestion()
  return new Error(wrapExternalContent(name, errorMessage(error)), { cause: error })
}

export class ToolRegistry {
  private tools = new Map<string, RegisteredTool>()
  /** Schema problems already logged, so a per-turn export warns once per tool. */
  private readonly reportedSchemaProblems = new Set<string>()
  private readonly scopedTools = new AsyncLocalStorage<{
    prefix: string
    tools: Map<string, RegisteredTool>
  } | null>()

  /** Settings and connection discovery update the live surface, outside a turn snapshot. */
  runWithLiveTools<T>(operation: () => T): T {
    return this.scopedTools.run(null, operation)
  }

  /** Keep an admitted external tool surface while ordinary tools remain live. */
  createToolScope(prefix: string, inherit = true): <T>(operation: () => T) => T {
    const tools = new Map(
      inherit ? [...this.currentTools()].filter(([name]) => name.startsWith(prefix)) : [],
    )
    return (operation) => this.scopedTools.run({ prefix, tools }, operation)
  }

  private toolStore(name: string): Map<string, RegisteredTool> {
    const scope = this.scopedTools.getStore()
    return scope && name.startsWith(scope.prefix) ? scope.tools : this.tools
  }

  private currentTools(): Map<string, RegisteredTool> {
    const scope = this.scopedTools.getStore()
    if (!scope) return this.tools
    return new Map([
      ...[...this.tools].filter(([name]) => !name.startsWith(scope.prefix)),
      ...scope.tools,
    ])
  }

  /**
   * Add a tool, replacing one of the same name. A first-party tool whose input
   * schema no agent could list throws, except in a packaged build: there the
   * exports leave it out with a warning instead, so one mistake cannot stop the
   * app starting. Tools marked `untrustedSchema` are never checked here; their
   * schemas are input, filtered the same way at export.
   */
  register<TArgs>(tool: ToolDefinition<TArgs>): void {
    if (tool.untrustedSchema !== true && !isElectronAppPackaged()) assertAgentInputSchemas(tool)
    this.toolStore(tool.name).set(tool.name, {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.rawParameters ? { rawParameters: tool.rawParameters } : {}),
      parse: (rawArgs) => tool.parameters.parse(rawArgs),
      execute: (args, signal) => tool.execute(tool.parameters.parse(args), signal),
      provenance: tool.provenance ?? 'workspace',
      clampNumericRangeArgs: tool.clampNumericRangeArgs ?? false,
    })
  }

  unregister(name: string): void {
    this.toolStore(name).delete(name)
  }

  /**
   * The tools as models see them in `dialect`. One that no agent could list
   * (see `modelFacingInputSchema`) is left out with a warning rather than
   * poisoning the whole toolset: a provider rejects the entire request, and
   * Claude Code drops every tool of the server, over one such schema.
   */
  private modelFacing(
    tools: readonly RegisteredTool[],
    dialect: ToolSchemaDialect,
  ): ModelFacingTool[] {
    const facingTools: ModelFacingTool[] = []
    for (const tool of tools) {
      const facing = modelFacingInputSchema(tool, dialect)
      if ('schema' in facing) {
        facingTools.push({ name: tool.name, description: tool.description, schema: facing.schema })
        continue
      }
      const key = `${tool.name}\u0000${dialect}\u0000${facing.problem}`
      if (this.reportedSchemaProblems.has(key)) continue
      this.reportedSchemaProblems.add(key)
      console.warn(`[tools] Not offering "${tool.name}" to models (${dialect}): ${facing.problem}`)
    }
    return facingTools
  }

  /**
   * Tools in a fixed order, sorted by name, with **OpenAPI 3.0** input schemas
   * for Copse's own providers. `tools` sits ahead of the whole conversation in
   * the request, so anything that reorders it re-prefills the thread. Insertion
   * order is not stable: settings toggles unregister and re-register tools, and
   * MCP servers connect late, so the same set of tools would otherwise
   * serialize differently from one turn to the next.
   */
  toLLMTools(): LLMTool[] {
    const ordered = Array.from(this.currentTools().values()).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    return this.modelFacing(ordered, 'openapi-3.0').map(({ name, description, schema }) => ({
      name,
      description,
      parameters: schema,
    }))
  }

  /**
   * {@link toLLMTools} narrowed to an allow-list, for subagents and workers that
   * get a fixed tool set. Keeps the stable name order; names not registered (or
   * not model-facing) are simply absent.
   */
  toLLMToolsNamed(names: Iterable<string>): LLMTool[] {
    const allowed = new Set<string>(names)
    return this.toLLMTools().filter((tool) => allowed.has(tool.name))
  }

  /** Lightweight inventory for Settings; never converts parameter schemas. */
  catalogTools(): ToolCatalogDescriptor[] {
    return Array.from(this.currentTools().values(), ({ name, description }) => ({
      name,
      description,
    }))
  }

  /**
   * Tools in MCP shape with **draft 2020-12** input schemas. The Anthropic API
   * validates MCP tool schemas against 2020-12 and rejects the openapi-3.0
   * flavor {@link toLLMTools} emits (`nullable`, boolean `exclusiveMinimum`) —
   * an external agent that mounts such a tool dies with a 400 on its next
   * model call.
   */
  toMcpTools(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    return this.modelFacing(Array.from(this.currentTools().values()), 'draft-2020-12').map(
      ({ name, description, schema }) => ({ name, description, inputSchema: schema }),
    )
  }

  /** Validate a queued call with the same schema used for execution. */
  validateArgs(name: string, args: unknown): void {
    const tool = this.toolStore(name).get(name)
    if (!tool) throw new Error(`Unknown tool: ${name}`)
    tool.parse(args)
  }

  /** Coerce recovered text-tool-call args, leaving invalid known calls for execute to explain. */
  tryCoerceArgs(name: string, rawArgs: unknown): Record<string, unknown> | null {
    const tool = this.toolStore(name).get(name)
    if (!tool) return null
    if (!isRecord(rawArgs)) return null
    const asWritten = tool.parameters.safeParse(rawArgs)
    if (asWritten.success) return expectRecord(asWritten.data)
    // Text-recovered values are all strings. Type ("3000" → 3000, "true" →
    // true) only the keys whose string the schema rejected, so a string field
    // such as `old_string` keeps "3000" instead of failing as a number.
    const rejected = new Set(asWritten.error.issues.map((issue) => issue.path[0]))
    const typed = coerceStringlyTypedToolArgs(rawArgs)
    const args = Object.fromEntries(
      Object.entries(rawArgs).map(([key, value]) => [key, rejected.has(key) ? typed[key] : value]),
    )
    const parsed = tool.parameters.safeParse(args)
    if (parsed.success) return expectRecord(parsed.data)
    // Keep invalid known calls in the tool channel. execute either clamps a
    // numeric range miss and reports the adjustment, or returns its readable
    // schema error to the model. Returning null here silently drops the call.
    return args
  }

  async execute(name: string, rawArgs: unknown, signal: AbortSignal): Promise<ToolExecuteResult> {
    const blocked = planToolBlockReason(name)
    if (blocked) return blocked
    const tool = this.toolStore(name).get(name)
    if (!tool) throw new Error(`Unknown tool: ${name}`)
    // A ZodError carries the issues array as its `message`, and the agent loop
    // puts that straight into the tool result — so a model that gets one field
    // wrong prints a JSON dump at the user instead of a sentence, and reads a
    // payload back instead of an instruction. Restate it before it escapes.
    let parsed: unknown
    let parseSucceeded = false
    let executeArgs = rawArgs
    let clampedNotes: string[] = []
    try {
      parsed = tool.parse(rawArgs)
      parseSucceeded = true
    } catch (err) {
      // Pure numeric-range misses (GPT calling find_files with max_results
      // 2000) keep their intent under clamping, so repair and run rather than
      // bounce; anything else keeps the plain schema error.
      const argsRecord = isRecord(rawArgs) ? rawArgs : null
      if (tool.clampNumericRangeArgs && err instanceof z.ZodError && argsRecord) {
        const repaired = clampNumericRangeArgs(err, argsRecord)
        if (repaired) {
          try {
            parsed = tool.parse(repaired.args)
            parseSucceeded = true
            executeArgs = repaired.args
            clampedNotes = repaired.notes
          } catch {
            // Unreachable today (the repair only rewrites values the schema's
            // own bounds name); fall through to the described error rather
            // than masking it.
          }
        }
      }
      if (!parseSucceeded) {
        const described = describeToolArgError(name, err)
        throw described ? new Error(described) : err
      }
    }
    const parsedFieldsBeforeGate = isRecord(parsed) ? new Map(Object.entries(parsed)) : null
    const mcpAnnotations = name.startsWith('mcp__') ? getMcpToolMeta(name)?.annotations : undefined
    if (isAgentRunReadonly()) {
      const blockReason = getReadonlyToolBlockReason(name, { mcpAnnotations })
      if (blockReason) return blockReason
    }
    // The check is passed by reference so the gate can stamp back a hook's
    // rewritten input (H1) and current-turn injected context (H2). Deferred
    // checkout preparation runs at the gate's post-hook seam: a blocking hook
    // can refuse without creating a branch, while allocation still precedes
    // host policy so approval keys and routing see the root the tool will use.
    const check: PermissionCheck = { toolName: name, args: parsed }
    const checkoutNotes: string[] = []
    const permitted = await ensurePermitted(check, signal, async (effectiveArgs) => {
      if (!isThreadCheckoutDeferred()) return
      const checkoutNote = await (
        await loadDeferredCheckout()
      ).prepareCheckoutForTool(name, effectiveArgs, mcpAnnotations)
      if (checkoutNote !== null) checkoutNotes.push(checkoutNote)
    })
    if (!permitted) {
      return toolPermissionDeniedMessage(
        name,
        check.denial ?? (signal.aborted ? { by: 'cancelled' } : undefined),
      )
    }
    if (signal.aborted)
      throw new DOMException(`Tool call "${name}" was cancelled before execution.`, 'AbortError')

    // The registered wrapper parses once more immediately before execution so
    // schema transforms apply exactly once to the value the tool receives. Feed
    // it only fields the gate changed or added, on top of the repaired raw
    // input; copying every already-parsed field would transform unchanged ones
    // twice. Hook rewrites are shallow top-level merges by contract (H1).
    if (isRecord(executeArgs) && isRecord(check.args) && parsedFieldsBeforeGate) {
      const rewrittenFields = Object.entries(check.args).filter(
        ([key, value]) =>
          !parsedFieldsBeforeGate.has(key) || !Object.is(parsedFieldsBeforeGate.get(key), value),
      )
      if (rewrittenFields.length > 0) {
        executeArgs = { ...executeArgs, ...Object.fromEntries(rewrittenFields) }
      }
    }

    // Search caching is scoped to a thread's fixed execution root, so it needs
    // the trusted per-turn context — never the renderer-selected workspace.
    // Outside an agent turn (plain IPC, tests) there is no thread to key on and
    // nothing is cached.
    const context = getThreadExecutionContext()
    const identity: ToolCacheIdentity | null = context
      ? { threadId: context.threadId, root: context.root, branch: context.branch }
      : null
    const cacheable = identity !== null && CACHEABLE_TOOLS.has(name)
    const cached = cacheable ? getCachedToolResult(identity, name, check.args) : undefined
    let result: ToolExecuteResult
    if (cached !== undefined) {
      result = cached
    } else {
      // The registered execute wrapper parses again. Pass the same input used
      // for the first parse so schema transforms are applied exactly once to
      // the value each consumer sees.
      try {
        result = await tool.execute(executeArgs, signal)
      } catch (error) {
        throw tool.provenance === 'external' ? externalToolError(tool.name, error) : error
      }
      if (identity && !isToolAllowedInReadonlyMode(name, { mcpAnnotations })) {
        // A tool that can mutate the workspace ran — this thread's cached
        // results may now be stale.
        invalidateThreadToolCache(identity.threadId)
      } else if (cacheable && !isActiveSshWorkspace()) {
        // Only cache what we can invalidate. SSH workspaces have no local
        // fs.watch, and a root we failed to watch would be stuck serving stale
        // results for the rest of the thread. Arming the watcher walks the whole
        // checkout synchronously, so it happens after this call returns rather
        // than inside it; this result goes uncached until then.
        if (isExecutionRootWatched(identity.root)) {
          setCachedToolResult(identity, name, check.args, result)
        } else {
          watchExecutionRootSoon(identity.root)
        }
      }
    }
    // Provenance envelope (docs/plans/context-provenance.md): results whose
    // bytes come from beyond the workspace boundary are wrapped so the model
    // can tell them apart from workspace- and Copse-authored text. Applied
    // after caching (the cache holds the bare result) and before hook-injected
    // context, which is Copse-authored and must stay outside the envelope.
    // A thrown error from such a tool is wrapped where it is caught, above.
    if (tool.provenance === 'external') {
      // Phase 4: the turn now carries untrusted bytes — remembered memories
      // record that provenance so recall can surface it in later threads.
      markTurnExternalIngestion()
      result = wrapProvenance(tool.name, result)
    }
    // H2: a `toolGate` hook injected context into the current turn. Append the
    // pre-built system-reminder block (10k-capped) to this call's textual
    // result so the model reads it right after the tool output. The numeric-
    // range repair's clamp note rides the same channel: it is Copse-authored
    // context about the call, not tool output, and the model must read it.
    // A worktree this call allocated is announced on the same channel, first:
    // the model must learn its root moved from the first result produced there.
    const reminders = [
      ...checkoutNotes.map(formatSystemReminder),
      ...(clampedNotes.length > 0 ? [formatSystemReminder(describeClampRepair(clampedNotes))] : []),
      ...(check.injectContext !== undefined && check.injectContext.length > 0
        ? [check.injectContext]
        : []),
    ]
    return reminders.length > 0 ? appendSystemReminders(result, reminders) : result
  }

  /** Execute and unwrap structured tool results (e.g. file-edit line stats). */
  async executeNormalized(
    name: string,
    rawArgs: unknown,
    signal: AbortSignal,
  ): Promise<{
    result: string
    editStats?: { additions: number; deletions: number }
    resultFormat?: 'markdown'
    appendedReminderLengths?: number[]
    /**
     * Images a tool produced alongside its text (screenshots, generations, frames). Always returned
     * by `normalizeToolExecuteResult`; declared here so callers that can render
     * them — the ACP native-tool bridge — are not silently handed text only.
     */
    images?: ToolResultImage[]
    visualEvidence?: VisualEvidenceDraft[]
  }> {
    return normalizeToolExecuteResult(await this.execute(name, rawArgs, signal))
  }

  has(name: string): boolean {
    return this.toolStore(name).has(name)
  }

  /**
   * Who authors a registered tool's results, or undefined for an unknown name.
   * A caller that hands those results on under its own name (a code cell's
   * output) reads this to keep an external result marked as external.
   */
  provenanceOf(name: string): ToolProvenance | undefined {
    return this.toolStore(name).get(name)?.provenance
  }

  names(): string[] {
    return Array.from(this.currentTools().keys())
  }
}
