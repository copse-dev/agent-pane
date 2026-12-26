import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  lineList,
  revealInvisible,
  type HighRiskConfirmation,
  type HighRiskConfirmRow,
} from '@shared/high-risk-confirm.ts'
import { registeredAcpAgentsSchema } from './settings-writable.ts'
import {
  appearanceChangeLines,
  settingsChangeLines,
  settingsConsentDetail,
} from './settings-consent.ts'
import { AUTO_APPROVAL_LEVELS, DEFAULT_AUTO_APPROVAL_LEVEL } from '@shared/auto-approval.ts'
import { webAllowedOriginsWithDefaults } from '../security/web-origin-policy.ts'
import {
  findAcpCatalogEntry,
  KNOWN_ACP_AGENTS,
  type KnownAcpAgent,
} from '@shared/acp-known-agents.ts'
import { isAcpTuningCategory } from '@shared/acp.ts'

/**
 * The renderer-writable settings a hijacked chat view could turn into code
 * execution or a credential leak, and only in the direction that loosens them.
 * A write that touches one of these is confirmed in Copse's own window
 * (`windows/high-risk-confirm.ts`) even with the experimental "Confirm outside
 * the chat window" switch off. Every other setting is trusted to the in-app UI.
 *
 * Each entry says why it is here; add a setting only with the same kind of
 * reason.
 */

type Rows = HighRiskConfirmRow[]

const recordSchema = z.record(z.string(), z.unknown())

/** The value as a plain record, or null; zod narrows it so no predicate is asserted. */
function asRecord(value: unknown): Record<string, unknown> | null {
  const parsed = recordSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`
}

function commandLine(agent: Record<string, unknown>): string {
  const command = typeof agent['command'] === 'string' ? agent['command'] : ''
  if (command === '') return ''
  return [command, ...strings(agent['args'])].map(shellWord).join(' ')
}

const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|AUTH|PRIVATE|SESSION|COOKIE|DSN/i

/** An `Authorization`-style value: a scheme word, then the credential. */
const AUTH_VALUE = /^(Bearer|Basic|Token|Digest)\s+\S/i

/** The password in a URL's `user:password@` part. */
const URL_PASSWORD = /(\b[a-z][\w+.-]*:\/\/[^\s:@/]*:)[^\s@/]+@/gi

/**
 * Show a secret's shape, not the secret: the window must not become a way to
 * read one. A value is masked when its name suggests a credential or the value
 * reads as one, and a password inside a URL (such as `DATABASE_URL`) is hidden
 * whatever the name.
 */
export function maskSecret(name: string, value: string): string {
  if (value.length === 0) return value
  if (SECRET_NAME.test(name) || AUTH_VALUE.test(value)) {
    return value.length <= 8 ? '••••' : `••••${value.slice(-4)}`
  }
  return value.replace(URL_PASSWORD, '$1••••@')
}

/**
 * `env` as `NAME=value` lines. Empty placeholders Copse itself adds for a
 * catalog agent's documented variables (`knownToConfig`) are left out.
 */
function envLines(value: unknown, hints: ReadonlySet<string>): string {
  const env = asRecord(value)
  if (!env) return ''
  return lineList(
    Object.entries(env)
      .flatMap(([key, val]) => (typeof val === 'string' ? [[key, val] as const] : []))
      .filter(([key, val]) => !(val === '' && hints.has(key)))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, val]) => `${key}=${maskSecret(key, val)}`),
  )
}

/** The catalog agent with this id, when its command line is exactly the catalog's. */
function catalogAgent(agent: Record<string, unknown>): KnownAcpAgent | undefined {
  const known = KNOWN_ACP_AGENTS.find((candidate) => candidate.id === agent['id'])
  if (!known || agent['command'] !== known.command) return undefined
  const args = strings(agent['args'])
  return args.length === known.args.length && args.every((arg, i) => arg === known.args[i])
    ? known
    : undefined
}

function sandboxText(value: unknown): string {
  if (value === undefined) return '(no sandbox override)'
  if (value === false) return 'No sandbox: runs with your full account access'
  const sandbox = asRecord(value)
  if (!sandbox) return '(no sandbox override)'
  const lines = [`Network: ${strings(sandbox['allowedDomains']).join(', ') || 'none'}`]
  if (sandbox['allowMacOsKeychain'] === true) lines.push('Keychain: allowed')
  if (sandbox['allowMacOsTrustd'] === true) lines.push('Certificate service: allowed')
  const home = strings(sandbox['homeDirs'])
  if (home.length > 0) lines.push(`Home folders: ${home.map((dir) => `~/${dir}`).join(', ')}`)
  const scratch = strings(sandbox['scratchPaths'])
  if (scratch.length > 0) lines.push(`Writable paths: ${scratch.join(', ')}`)
  return lineList(lines)
}

/** Inheritance means a preset if one exists, not guaranteed confinement. */
function displayedSandbox(agent: Record<string, unknown>): string {
  const override = agent['sandbox']
  if (override !== undefined) return sandboxText(override)
  const id = agent['id']
  return typeof id === 'string' && findAcpCatalogEntry(id)?.sandbox
    ? 'Catalog sandbox when supported and enabled'
    : 'No sandbox: runs with your full account access'
}

function agentTitle(agent: Record<string, unknown>): string {
  const title = typeof agent['title'] === 'string' ? agent['title'] : agent['id']
  return `“${String(title)}”`
}

function row(
  label: string,
  value: string,
  previous?: string,
  multiline = false,
): HighRiskConfirmRow {
  const shown: HighRiskConfirmRow =
    previous === undefined || previous === value ? { label, value } : { label, value, previous }
  return multiline ? { ...shown, multiline } : shown
}

/** Agent fields shown as one line per entry. */
const MULTILINE_FIELDS = new Set(['Environment', 'Sandbox'])

/**
 * ACP agents: Copse spawns `command args` with `env`, inside `sandbox` (or
 * none), and passes `permissionMode` to the agent. Any of those set by a
 * hijacked view is code execution with the user's access. Title, model, config
 * options and the probe cache are not.
 */
function acpAgentRows(before: unknown, after: unknown): Rows {
  const prev = new Map<string, Record<string, unknown>>()
  for (const item of Array.isArray(before) ? before : []) {
    const agent = asRecord(item)
    if (agent && typeof agent['id'] === 'string') prev.set(agent['id'], agent)
  }
  const rows: Rows = []
  for (const item of Array.isArray(after) ? after : []) {
    const agent = asRecord(item)
    if (!agent || typeof agent['id'] !== 'string') continue
    const old = prev.get(agent['id'])
    const start = rows.length
    const name = agentTitle(agent)
    // A catalog agent's own command line (as onboarding and "Add agent" write
    // it) is Copse's choice, not the renderer's, so it is not asked about.
    // Empty placeholders for a catalog id's documented variables set nothing.
    const hints = new Set(
      KNOWN_ACP_AGENTS.find((candidate) => candidate.id === agent['id'])?.envHints ?? [],
    )
    const fields: [string, (a: Record<string, unknown>) => string][] = [
      ['Command', (a): string => (catalogAgent(a) ? '' : commandLine(a))],
      ['Environment', (a): string => envLines(a['env'], hints)],
      ['Sandbox', (a): string => sandboxText(a['sandbox'])],
      [
        'Permission mode',
        (a): string => (typeof a['permissionMode'] === 'string' ? a['permissionMode'] : ''),
      ],
    ]
    for (const [label, read] of fields) {
      const next = read(agent)
      const displayed = label === 'Sandbox' ? displayedSandbox(agent) : next
      if (old === undefined) {
        // A new agent: show how it starts, and anything beyond the defaults.
        if (next !== read({}))
          rows.push(
            row(
              `${label} for new agent ${name}`,
              displayed,
              undefined,
              MULTILINE_FIELDS.has(label),
            ),
          )
        continue
      }
      const was = read(old)
      if (was === next) continue
      // Clearing a saved permission mode hands the choice back to the agent's
      // own default, which may be looser, so that is asked about too.
      if (next === '' && label !== 'Permission mode') continue
      rows.push(
        row(
          `${label} for ${name}`,
          displayed || '(agent default)',
          (label === 'Sandbox' ? displayedSandbox(old) : was) || undefined,
          MULTILINE_FIELDS.has(label),
        ),
      )
    }
    rows.push(...configOptionRows(name, old, agent))
    if (old === undefined && agent['sandbox'] === undefined && rows.length > start) {
      rows.push(row(`Sandbox for new agent ${name}`, displayedSandbox(agent)))
    }
  }
  return rows
}

const optionSchema = z.object({ configId: z.string(), name: z.string(), category: z.string() })
const optionsSchema = z.array(z.unknown())

/** The probe cache's `{configId → option}`, skipping malformed entries. */
function advertisedOptions(
  agent: Record<string, unknown> | undefined,
): Map<string, z.infer<typeof optionSchema>> {
  const options = new Map<string, z.infer<typeof optionSchema>>()
  const list = optionsSchema.safeParse(agent?.['availableConfigOptions'])
  for (const item of list.success ? list.data : []) {
    const option = optionSchema.safeParse(item)
    if (option.success) options.set(option.data.configId, option.data)
  }
  return options
}

/**
 * ACP session config options are applied with `session/set_config_option`
 * before the first prompt. A `mode` option is the agent's own permission mode
 * (the successor to `permissionMode`), so choosing one is asked about; effort
 * and tuning picks are not ({@link isAcpTuningCategory}). Only the cache
 * stored before this write can exempt an option. A renderer write cannot set
 * an option's category ({@link trustedConfigCategories}), and a host may
 * neither relabel nor drop an option that is asked about
 * (`host-store-write-policy.ts`), so no write, now or later, can relabel a
 * mode as reasoning effort to skip this.
 */
function configOptionRows(
  name: string,
  old: Record<string, unknown> | undefined,
  agent: Record<string, unknown>,
): Rows {
  const rows: Rows = []
  const stored = advertisedOptions(old)
  const next = advertisedOptions(agent)
  const before = asRecord(old?.['configOptions']) ?? {}
  const after = asRecord(agent['configOptions']) ?? {}
  // A removed selection is a change to the agent's default, so include it.
  const ids = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const id of ids) {
    const raw = after[id]
    const value = typeof raw === 'string' ? raw : '(agent default)'
    if (before[id] === raw || (raw === undefined && typeof before[id] !== 'string')) continue
    const category = stored.get(id)?.category
    if (isAcpTuningCategory(category)) continue
    const label = stored.get(id)?.name ?? next.get(id)?.name ?? id
    const was = before[id]
    rows.push(row(`${label} for ${name}`, value, typeof was === 'string' ? was : undefined))
  }
  return rows
}

/** Categories Copse's own probe saw this run, by agent id then `configId`. */
const probedCategories = new Map<string, Map<string, string>>()

/** Remember what Copse's probe reported, so a renderer write cannot restate it. */
export function recordProbedConfigCategories(
  agentId: string,
  options: readonly { configId: string; category: string }[] | undefined,
): void {
  probedCategories.set(
    agentId,
    new Map((options ?? []).map((option) => [option.configId, option.category])),
  )
}

/**
 * The config-option cache is written by the renderer after it asks main to
 * probe, but an option's category decides whether changing it is asked about,
 * so the renderer's word is not taken for it. Each option keeps the category
 * Copse's probe reported this run, else the one already stored, else `other`
 * (which is asked about). A real relabel therefore arrives only from a probe.
 */
export function trustedConfigCategories(value: unknown, stored: unknown): unknown {
  if (!Array.isArray(value)) return value
  const storedById = new Map<string, Record<string, unknown>>()
  for (const item of Array.isArray(stored) ? stored : []) {
    const agent = asRecord(item)
    if (agent && typeof agent['id'] === 'string') storedById.set(agent['id'], agent)
  }
  return value.map((item: unknown) => {
    const agent = asRecord(item)
    const options = agent?.['availableConfigOptions']
    if (!agent || typeof agent['id'] !== 'string' || !Array.isArray(options)) return item
    const probed = probedCategories.get(agent['id'])
    const kept = advertisedOptions(storedById.get(agent['id']))
    return {
      ...agent,
      availableConfigOptions: options.map((entry: unknown) => {
        const option = asRecord(entry)
        if (!option || typeof option['configId'] !== 'string') return entry
        const id = option['configId']
        const category = probed?.get(id) ?? kept.get(id)?.category ?? 'other'
        return category === option['category'] ? entry : { ...option, category }
      }),
    }
  })
}

/**
 * A switch that loosens protection when it moves to `risky` from its effective
 * current value (`fallback` when unset), so turning a default back on is not
 * asked about but undoing the user's own hardening is.
 */
interface Toggle {
  label: string
  risky: boolean
  fallback: boolean
}

const TOGGLES: Record<string, Toggle> = {
  // MCP tools that call themselves read-only run without a prompt.
  mcpAutoAllowReadOnly: {
    label: 'Allow read-only MCP tools without asking',
    risky: true,
    fallback: false,
  },
  // Project hooks are commands from the repository, some declared unsandboxed.
  cursorHooksEnabled: { label: 'Run project hooks', risky: true, fallback: false },
  // New threads start able to write when the user had chosen read-only.
  defaultReadonlyMode: { label: 'Start new threads read-only', risky: false, fallback: false },
  // The classifier is the check that stops harmful commands under Guarded YOLO.
  safetyClassifierEnabled: { label: 'Safety classifier', risky: false, fallback: true },
  // Commits can sign or push with keys held by the SSH agent.
  gitCommitSshAgentSocketAccess: {
    label: 'Let git commits use your SSH agent',
    risky: true,
    fallback: true,
  },
  // Hands GitHub credentials to agent commands.
  githubCredentialBrokerEnabled: {
    label: 'Give agent commands your GitHub credentials',
    risky: true,
    fallback: false,
  },
}

/** Lists where an added entry lets something run or leave without a prompt. */
const ALLOW_LISTS: Record<string, string> = {
  // Commands that run outside the sandbox with no prompt.
  trustedShellCommands: 'Commands allowed to run unsandboxed without asking',
  // Hosts ssh/scp/rsync may reach under Guarded YOLO, a way to copy files out.
  trustedSshHosts: 'SSH hosts allowed without asking',
  // Registries installs may pull from, and install scripts run.
  trustedPackageRegistries: 'Package registries allowed without asking',
  // Sites agent web tools may send requests to, a way to send data out.
  webAllowedOrigins: 'Websites agents may reach without asking',
  // Hosts that receive prompts and the provider's stored API key.
  approvedProviderHosts: 'Model provider hosts',
}

/**
 * Where the remote agent API key is sent. A changed URL sends that key to a
 * different server.
 */
const ENDPOINTS: Record<string, string> = {
  remoteAgentBaseUrl: 'Cloud agent server (receives your API key)',
}

function show(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'On' : 'Off'
  return value === undefined ? '(unset)' : JSON.stringify(value)
}

/** Rows for every high-risk part of this settings write; empty when none. */
export function highRiskSettingRows(
  changes: Record<string, unknown>,
  current: (key: string) => unknown,
): Rows {
  const rows: Rows = []
  for (const [key, value] of Object.entries(changes).sort(([a], [b]) => a.localeCompare(b))) {
    if (value === undefined) continue
    const before = current(key)
    if (key === 'registeredAcpAgents') {
      rows.push(...acpAgentRows(before, value))
      continue
    }
    const toggle = TOGGLES[key]
    if (toggle) {
      const was = typeof before === 'boolean' ? before : toggle.fallback
      if (value === toggle.risky && was !== toggle.risky) {
        rows.push(row(toggle.label, show(value), show(was)))
      }
      continue
    }
    const list = ALLOW_LISTS[key]
    if (list) {
      // Compare with what is in force now: an empty or unset web allow-list
      // means the shipped defaults, which Settings writes back on first save.
      const effective =
        key === 'webAllowedOrigins'
          ? webAllowedOriginsWithDefaults(strings(before))
          : strings(before)
      const had = new Set(effective)
      const added = strings(value).filter((item) => !had.has(item))
      if (added.length > 0)
        rows.push({ label: `Added to ${list}`, value: lineList(added), multiline: true })
      continue
    }
    if (key === 'shellAutoApprovalLevel') {
      const rank = (level: unknown): number =>
        AUTO_APPROVAL_LEVELS.findIndex((candidate) => candidate === level)
      // Shell commands up to this tier run without a prompt. Unset means the
      // shipped default, reads only.
      const was = rank(before) < 0 ? DEFAULT_AUTO_APPROVAL_LEVEL : String(before)
      if (rank(value) > rank(was)) {
        rows.push(row('Shell commands approved automatically', show(value), was))
      }
      continue
    }
    const endpoint = ENDPOINTS[key]
    if (endpoint && typeof value === 'string' && value.trim() !== '' && value !== before) {
      rows.push(
        row(endpoint, value, typeof before === 'string' && before !== '' ? before : undefined),
      )
    }
  }
  return rows
}

/** Keys this module classifies; exported for the test that guards the list. */
export const HIGH_RISK_SETTING_KEYS: readonly string[] = [
  'registeredAcpAgents',
  'shellAutoApprovalLevel',
  ...Object.keys(TOGGLES),
  ...Object.keys(ALLOW_LISTS),
  ...Object.keys(ENDPOINTS),
]

/** A renderer's `registeredAcpAgents` write, with categories only Copse may set. */
export function trustedAcpAgentsWrite(
  value: unknown,
  current: (key: string) => unknown,
): z.infer<typeof registeredAcpAgentsSchema> {
  return registeredAcpAgentsSchema.parse(
    trustedConfigCategories(value, current('registeredAcpAgents')),
  )
}

function highRiskSettingsTitle(rows: readonly { label: string }[]): string {
  if (rows.every((row) => /for (new agent )?“/.test(row.label))) return 'Change how an agent runs?'
  return rows.length === 1 ? 'Allow this security change?' : 'Allow these security changes?'
}

/**
 * Show the complete consent-worthy change when any part of a save is high-risk.
 * The detailed summary includes ordinary keys and other fields of structured
 * high-risk keys; simple high-risk values are already shown as their own rows.
 */
function highRiskWindowRows(
  changes: Record<string, unknown>,
  current: (key: string) => unknown,
): { rows: HighRiskConfirmRow[]; highRisk: number; fingerprint: string } {
  const rows = highRiskSettingRows(changes, current)
  const appearance = rows.length ? [...appearanceChangeLines(changes, current).values()] : []
  const additionalChanges = Object.fromEntries(
    Object.entries(changes).filter(
      ([key, value]) =>
        (typeof value === 'object' && value !== null) ||
        highRiskSettingRows({ [key]: value }, current).length === 0,
    ),
  )
  const all =
    rows.length === 0
      ? []
      : [
          ...settingsChangeLines(additionalChanges, current, { redactAcpEnvironment: true }),
          ...appearance,
        ]
  // Never send the unmasked diff to the window. Bind the answer to it in main
  // so credential rotations with identical masked text still invalidate it.
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([rows, settingsChangeLines(additionalChanges, current), appearance]))
    .digest('hex')
  return {
    rows:
      all.length === 0
        ? rows
        : [...rows, { label: 'Every change in this save', value: lineList(all), multiline: true }],
    highRisk: rows.length,
    fingerprint,
  }
}

interface SshReview {
  title: string
  detail: string
  approveLabel: string
}

const aliasEntry = z.strictObject({ id: z.string(), label: z.string(), host: z.string() })

// Shape chooses the wording, never the authority. An agent can propose exactly
// the same write as the picker. Both must get an independent main-owned answer.
function sshWorkspaceReview(
  changes: Record<string, unknown>,
  current: (key: string) => unknown,
): SshReview | undefined {
  if (changes['sshWorkspaceEnabled'] === true) {
    const appearance = appearanceChangeLines(changes, current)
    if (Object.keys(changes).some((key) => key !== 'sshWorkspaceEnabled' && !appearance.has(key)))
      return
    return {
      title: 'Turn on SSH workspaces?',
      detail:
        'Copse can run shell commands, Git, search and file tools on machines you choose over SSH. ' +
        'Copse applies no sandbox there. Ordinary commands still require approval.\n\n' +
        'You can turn this off in Settings → Machines.' +
        (appearance.size ? '\n\nAlso saving\n' + [...appearance.values()].join('\n') : ''),
      approveLabel: 'Turn on SSH workspaces',
    }
  }
  if (Object.keys(changes).length !== 1) return
  const next = changes['sshWorkspaceHosts']
  if (!Array.isArray(next)) return
  const before = current('sshWorkspaceHosts') ?? []
  if (!Array.isArray(before) || next.length !== before.length + 1) return
  if (!isDeepStrictEqual(before, next.slice(0, -1))) return
  const added = aliasEntry.safeParse(next.at(-1))
  if (!added.success || added.data.label !== added.data.host) return
  const { id, host } = added.data
  if (before.some((entry) => asRecord(entry)?.['id'] === id)) return
  return {
    title: 'Save SSH machine?',
    detail: `SSH host: ${revealInvisible(JSON.stringify(host))}\nMachine ID: ${JSON.stringify(id)}\n\nThis saves the machine in Copse. Host key checks still apply.`,
    approveLabel: 'Save machine',
  }
}

function settingsWriteReview(
  changes: Record<string, unknown>,
  current: (key: string) => unknown,
):
  | { fingerprint: string; window: HighRiskConfirmation }
  | { fingerprint: string; native: string; ssh: SshReview | undefined }
  | null {
  const { rows, highRisk, fingerprint } = highRiskWindowRows(changes, current)
  if (highRisk > 0) {
    return {
      fingerprint: 'window:' + fingerprint,
      window: {
        title: highRiskSettingsTitle(rows.slice(0, highRisk)),
        summary:
          'This lets Copse run commands or send credentials in a new way. Only continue if you made this change.',
        rows,
        approveLabel: 'Apply change',
      },
    }
  }
  const detail = settingsConsentDetail(changes, current)
  if (detail === null) return null
  const ssh = sshWorkspaceReview(changes, current)
  return {
    fingerprint: ssh ? 'ssh:' + JSON.stringify([detail, ssh.detail]) : 'native:' + detail,
    native: detail,
    ssh,
  }
}

/** One decision per snapshot; if the stored state changes, review the new exact diff. */
export async function confirmSettingsWrite(
  changes: Record<string, unknown>,
  current: (key: string) => unknown,
  ask: {
    window: (confirmation: HighRiskConfirmation) => Promise<boolean>
    ssh?: (confirmation: SshReview) => Promise<boolean>
    native: (detail: string) => Promise<boolean>
  },
): Promise<boolean> {
  let shown: string | null = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const review = settingsWriteReview(changes, current)
    if (review === null || review.fingerprint === shown) return true
    const approved = await ('window' in review
      ? ask.window(review.window)
      : review.ssh && ask.ssh
        ? ask.ssh(review.ssh)
        : ask.native(review.native))
    if (!approved) return false
    shown = review.fingerprint
  }
  const review = settingsWriteReview(changes, current)
  return review === null || review.fingerprint === shown
}
