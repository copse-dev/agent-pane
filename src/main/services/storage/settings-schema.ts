import { z } from 'zod'
import { machineStoreSchema } from '../machines/machine-store.ts'
import { machineSshRoutesSchema } from '@shared/machines.ts'
import { classifierProfileSchema } from '@copse/llm/classifiers/schemas.ts'
import { validateCredentialBaseUrl } from '@copse/llm/credential-url.ts'
import {
  autoApprovalLevelSchema,
  RENDERER_WRITABLE_SETTING_SCHEMAS,
  trustedShellCommandsSchema,
  webAllowedOriginsSchema,
} from './settings-writable.ts'
import { TOOL_PERMISSION_POLICIES } from '@shared/types/tool-permissions.ts'
import { MAX_SANDBOX_READ_FOLDERS_PER_PROJECT } from '@shared/sandbox-read-access.ts'

// A provider base URL carries the provider's API key as an Authorization header,
// so it must be a safe credential URL (https:, or http: only for loopback) and
// carry no embedded userinfo. Empty/absent means "use the preset default".
const providerBaseUrlSchema = z
  .string()
  .max(2048)
  .superRefine((value, ctx) => {
    if (value.trim() === '') return
    try {
      validateCredentialBaseUrl(value, 'Provider base URL')
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : 'Invalid provider base URL',
      })
    }
  })

// Schema registry for keys persisted in the `settings` electron-store. Reads
// validate against the matching schema (corrupt values fall back to the default)
// and writes validate before persisting. Keys without an entry keep the legacy
// untyped behaviour, so adding a schema here is incremental and non-breaking.
//
// Registering a key is NOT optional for anything the renderer reads back.
// `settings:get` calls `getSetting(key, null)`, and with no schema that read
// falls through to the fallback type-check — where a `null` fallback matches
// only `null`. An unregistered key therefore reads back as `null` whatever is
// stored, so the Settings form shows its default and then writes that emptied
// value back on the next save. `settings-schema.test.ts` asserts every key in
// the security bundle is registered here.

const windowBoundsSchema = z.object({
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().positive(),
  height: z.number().positive(),
})

const extraProviderModelSchema = z.object({
  id: z.string().min(1).max(256),
  contextWindow: z.number().int().positive().optional(),
  // Per-MTok USD rates, when the provider reports them (e.g. HF router). Used by
  // the cost estimator for models absent from the static cloud catalog.
  inputPricePerMTok: z.number().min(0).optional(),
  outputPricePerMTok: z.number().min(0).optional(),
})

// Persisted override (for a built-in preset) or full definition (for a user
// custom). `slug` matches the URL-safe form derived from a base-URL hostname.
export const storedExtraProviderSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]{1,64}$/),
  label: z.string().max(256).optional(),
  baseUrl: providerBaseUrlSchema.optional(),
  keyPrefix: z.string().max(64).optional(),
  apiStyle: z.enum(['chat-completions', 'responses']).optional(),
  models: z.array(extraProviderModelSchema).max(256).optional(),
  fallbackContextWindow: z.number().int().positive().optional(),
  includeUsage: z.boolean().optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
})

export const extraProvidersSchema = z.array(storedExtraProviderSchema).max(64)

// Cached per-MTok rates from the OpenRouter catalog, keyed by the
// `openrouter:<modelId>` selection string. Written after each successful catalog
// fetch so the usage ledger can price OpenRouter turns offline (and after a
// model is delisted upstream). Entries are re-validated on read by
// `parseModelPricingMap`, so this schema only has to keep the store's shape sane.
const modelPricingEntrySchema = z.object({
  inputPricePerMTok: z.number().min(0),
  outputPricePerMTok: z.number().min(0),
  cacheReadPricePerMTok: z.number().min(0).optional(),
  cacheCreationPricePerMTok: z.number().min(0).optional(),
})

export const openRouterPricingSchema = z.record(z.string().max(256), modelPricingEntrySchema)

// Model-card probe outcomes keyed by URL: whether it resolved, and when we
// last checked. The resolver caps the map itself; the max here is the backstop
// that stops a corrupt store from loading an unbounded object.
export const modelCardProbeCacheSchema = z.record(
  z.string().max(2048),
  z.object({ ok: z.boolean(), at: z.number() }),
)

export const MAIN_ONLY_SETTING_SCHEMAS = {
  machineConnections: machineStoreSchema,
  machineSshRoutes: machineSshRoutesSchema,
  classifierProviders: z.strictObject({
    version: z.literal(1),
    profiles: z
      .array(classifierProfileSchema)
      .max(64)
      .refine(
        (profiles) => new Set(profiles.map((profile) => profile.id)).size === profiles.length,
        'Classifier profile IDs must be unique',
      ),
  }),
  // The classifier connection that screens shell commands and terminal reads.
  // A key of its own, so builds that predate it still read `classifierProviders`.
  safetyScreeningClassifier: z.string().regex(/^[a-z0-9-]{1,53}$/),
  // The classifier connection that answers background questions (roadmap
  // complexity and category) before the small-tasks model.
  backgroundClassifier: z.string().regex(/^[a-z0-9-]{1,53}$/),
  windowBounds: windowBoundsSchema,
  // Security / safety toggles read in the main process.
  localServerUrl: z.string().max(2048),
  safetyClassifierEnabled: z.boolean(),
  // Strict-mode hard-deny bar for confident + destructive external commands (1 = off).
  safetyExternalDenyThreshold: z.number().min(0).max(1),
  safetyModel: z.string().max(256),
  reviewModel: z.string().max(256),
  autoRunSandboxCommands: z.boolean(),
  // Folders outside a project its sandboxed commands may read, keyed by project
  // root (Settings → Permissions → Sandbox read access). Main-only: a folder is
  // added by answering a read prompt, never by the renderer, which may only
  // remove one through `settings:revoke-sandbox-read-folder`.
  // Off by default: with it on, the background turn host keeps firing
  // schedules after Copse closes (docs/plans/harness-worker-roadmap.md, R6).
  // Main-only: turned on through `settings:set-schedules-run-while-closed`,
  // which asks in a native dialog first.
  schedulesRunWhileClosed: z.boolean(),
  // Off by default: with it on and Mobile Companion enabled, the background
  // turn host serves the paired phones after Copse closes (R7). Main-only:
  // turned on through `settings:set-mobile-connected-while-closed`.
  mobileConnectedWhileClosed: z.boolean(),
  sandboxReadProjectFolders: z.record(
    z.string().min(1).max(4096),
    z.array(z.string().min(1).max(4096)).max(MAX_SANDBOX_READ_FOLDERS_PER_PROJECT),
  ),
  // Highest tier the deterministic auto-approval classifier may grant without a
  // prompt (see src/main/services/security/auto-approval.ts).
  shellAutoApprovalLevel: autoApprovalLevelSchema,
  // Command basenames trusted to run unsandboxed with no prompt (Settings →
  // Permissions). Registering the schema is what lets `settings:get` hand the
  // stored array back to the renderer — see the note above SETTING_SCHEMAS.
  trustedShellCommands: trustedShellCommandsSchema,
  mcpAutoAllowReadOnly: z.boolean(),
  // Per-tool user overrides. Missing entries preserve the existing dynamic
  // permission policy; stable keys are constructed in tool-permissions.ts.
  threadReadAccess: z.array(z.string().min(1)),
  threadSendAccess: z.array(z.string().min(1)),
  threadSubthreadAccess: z.array(z.string().min(1)),
  threadSubthreadOwners: z.array(
    z.object({
      projectId: z.string().min(1),
      parentThreadId: z.string().min(1),
      threadId: z.string().min(1),
      key: z.string().min(1),
      pendingCreation: z.literal(true).optional(),
    }),
  ),
  toolPermissionOverrides: z
    .record(z.string().min(1).max(8192), z.enum(TOOL_PERMISSION_POLICIES))
    .refine((value) => Object.keys(value).length <= 10_000, 'Too many tool permission overrides'),
  // Cursor-hooks toggle (Settings → Sources) and the per-thread read-only
  // default (Settings → Permissions). Both are written through the security
  // bundle and read back by the Settings form.
  cursorHooksEnabled: z.boolean(),
  defaultReadonlyMode: z.boolean(),
  safeInstallEnabled: z.boolean(),
  mockFollowUps: z.boolean(),
  webAllowedOrigins: webAllowedOriginsSchema,
  webAllowUserApproval: z.boolean(),
  browserAllowUserApproval: z.boolean(),
  // Mac apps computer use may operate without asking (desktop-app-policy.ts).
  // Written only by the permission gate's "Always allow" answer.
  desktopControlAllowedApps: z
    .array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/))
    .max(256),
  // Custom LLM provider host allowlist (issue #438). Host keys only (no scheme).
  approvedProviderHosts: z.array(z.string().max(256)).max(256),
  providerAllowUserApproval: z.boolean(),
  // User's OpenAI-compatible providers: preset overrides + custom definitions.
  // Managed via dedicated IPC (settings:save-extra-provider), not settings:set.
  extraProviders: extraProvidersSchema,
  // Written by the OpenRouter catalog fetch; read by the cost estimator.
  openRouterPricing: openRouterPricingSchema,
  // Model-card URL liveness cache, keyed by URL (see model-card-resolver.ts).
  // Purely derived — safe to drop; it only costs a re-probe.
  modelCardProbeCache: modelCardProbeCacheSchema,
} as const satisfies Record<string, z.ZodType>

const SETTING_SCHEMAS: Record<string, z.ZodType> = {
  ...RENDERER_WRITABLE_SETTING_SCHEMAS,
  ...MAIN_ONLY_SETTING_SCHEMAS,
}

export function registeredSettingKeys(): string[] {
  return Object.keys(SETTING_SCHEMAS)
}

/** The validation schema for a settings key, or `undefined` if none is registered. */
export function getSettingSchema(key: string): z.ZodType | undefined {
  return Object.prototype.hasOwnProperty.call(SETTING_SCHEMAS, key)
    ? SETTING_SCHEMAS[key]
    : undefined
}

/**
 * Whether a settings key is registered above.
 *
 * `settings:get` gates renderer reads on this. An unregistered key cannot be
 * read back through that IPC at all (see the note on the registry), so failing
 * the read outright is the only way the omission surfaces instead of quietly
 * degrading to `null`.
 */
export function isRegisteredSettingKey(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(SETTING_SCHEMAS, key)
}
