import { ACP_RETENTION_NOTICE } from '@shared/acp-retention.ts'
import { isConfirmationDeclined } from '../../confirmation-declined.ts'
import type { ApiClient } from '../../../preload/api.d.ts'
import type { AcpAgentConfig, AcpModeChoice, AcpModelChoice } from '@shared/types/acp.ts'
import {
  acpAgentSupportsImageGeneration,
  acpModelChoiceLabel,
  launchesAcpCatalogEntry,
  parseAcpAgentConfigs,
} from '@shared/acp.ts'
import {
  findAcpCatalogEntry,
  KNOWN_ACP_AGENTS,
  type DetectedAcpAgent,
  type KnownAcpAgent,
} from '@shared/acp-known-agents.ts'
import { el, clear } from '../../dom/helpers.ts'
import { setInlineMarkdown } from '../../markdown/inline-markdown.ts'
import { inlineStatus, setInlineStatus } from '../../dom/inline-status.ts'
import type { ModelOption } from '../model-options.ts'
import { mountModelSelectPicker } from '../model-picker.ts'
import type { AcpRegistryEntry } from '@shared/acp-registry.ts'
import { slugify } from '@shared/slug.ts'
import { createAcpRegistryBrowser } from './acp-registry-browser.ts'

// Settings panel for the coding agents installed on the user's own device that
// Copse drives as a client (the `acp:<id>` models). It scans the device
// (acp:detect-agents) and lists the known agents with their install + sign-in
// commands ("preinstall" guidance), one-click add, plus a CRUD editor over the
// `registeredAcpAgents` setting for configured/custom agents.
//
// ACP is the wire protocol and stays out of the product copy: to the user these
// are simply "agents on this device".
//
// Standalone, the panel owns a chip row that selects one agent and shows just
// its form. Embedded (the default in Settings), providers-section.ts owns a
// single chip row across every provider capability and drives this panel via
// `select`.
//
// Pure helpers (parse/format/upsert/knownToConfig) are exported and unit-tested;
// the rest is thin DOM glue that persists on every change via settings.set.

export interface AcpAgentsSection {
  root: HTMLElement
  /** Full refresh: re-read the config, scan the device, run auto-setup. */
  refresh: () => Promise<void>
  /**
   * Config-only refresh. Re-reads the saved agents and repaints without the
   * device scan, so a host can paint its chips before paying for a PATH walk.
   */
  reload: (signal?: AbortSignal) => Promise<void>
  /**
   * Device scan only: refreshes the installed / running badges without the
   * auto-setup pass, which may install adapters. For a host that wants correct
   * badges as soon as an agent is on screen but shouldn't install anything until
   * the user has actually chosen that agent.
   */
  scan: () => Promise<void>
  /** Ids this panel can render a form for, excluding the add-an-agent form. */
  agentIds: () => string[]
  /** Display name for an id this panel owns, or null when it owns no such id. */
  labelFor: (id: string) => string | null
  /** Whether the user has added this agent. */
  isConfigured: (id: string) => boolean
  /** Embedded mode only: show one agent's form (or the add form for `'other'`). */
  select: (id: string) => void
}

const AGENT_DATA_POLICY_URLS: Readonly<Record<string, string>> = {
  'claude-acp': 'https://github.com/anthropics/claude-code#data-collection-usage-and-retention',
  'claude-code-acp':
    'https://github.com/anthropics/claude-code#data-collection-usage-and-retention',
  gemini: 'https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md',
  'qwen-code': 'https://github.com/QwenLM/qwen-code/blob/main/docs/users/support/tos-privacy.md',
}

function retentionNotice(agent?: Pick<AcpAgentConfig, 'id' | 'command' | 'args'>): HTMLElement {
  const known = agent ? findAcpCatalogEntry(agent.id) : undefined
  const source =
    agent && known && launchesAcpCatalogEntry(agent, known)
      ? AGENT_DATA_POLICY_URLS[known.id]
      : undefined
  return el(
    'div',
    { class: 'acp-retention-notice' },
    el('span', { class: 'ui-badge provider-privacy-badge unknown' }, ACP_RETENTION_NOTICE.label),
    el('p', { class: 'field-hint' }, ACP_RETENTION_NOTICE.detail),
    ...(source
      ? [
          el(
            'p',
            { class: 'field-hint' },
            el(
              'a',
              { href: source, target: '_blank', rel: 'noopener noreferrer' },
              'Agent data policy',
            ),
          ),
        ]
      : []),
  )
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

/** `KEY=value` lines → an env record. Blank lines and lines without `=` are skipped. */
export function parseEnvText(text: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim()
  }
  return env
}

export function formatEnvText(env?: Record<string, string>): string {
  if (!env) return ''
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n')
}

/** One argument per line. */
export function parseArgsText(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

export function formatArgsText(args?: string[]): string {
  return (args ?? []).join('\n')
}

/** Replace the agent with the same id, or append it. */
export function upsertAgent(list: AcpAgentConfig[], agent: AcpAgentConfig): AcpAgentConfig[] {
  const idx = list.findIndex((a) => a.id === agent.id)
  if (idx === -1) return [...list, agent]
  const next = [...list]
  next[idx] = agent
  return next
}

/** Keep cached selector choices when a partial ACP probe omits that selector. */
export function selectorChoicesAfterProbe<T>(cached: T[], selector: { choices: T[] } | null): T[] {
  return selector?.choices ?? cached
}

export function removeAgent(list: AcpAgentConfig[], id: string): AcpAgentConfig[] {
  return list.filter((a) => a.id !== id)
}

/** Turn a known/detected agent into a config entry ready to persist (env values blanked). */
export function knownToConfig(known: KnownAcpAgent): AcpAgentConfig {
  const env = known.envHints?.length
    ? Object.fromEntries(known.envHints.map((name) => [name, '']))
    : undefined
  return {
    id: known.id,
    title: known.title,
    command: known.command,
    ...(known.args.length ? { args: known.args } : {}),
    ...(env ? { env } : {}),
    enabled: true,
  }
}

/** Registry metadata opens a disabled draft in a namespace with no catalog grants. */
export function registryToDraft(entry: AcpRegistryEntry): AcpAgentConfig {
  let id = `registry-${entry.id}`
  if (id.length > 64) {
    // Keep the readable prefix and include the entire registry identity. This
    // is a name, not an authentication token; duplicate validation still applies.
    let hash = 0xcbf29ce484222325n
    for (const character of entry.id) {
      hash = BigInt.asUintN(64, (hash ^ BigInt(character.charCodeAt(0))) * 0x100000001b3n)
    }
    id = `${id.slice(0, 47)}-${hash.toString(16).padStart(16, '0')}`
  }
  return {
    id,
    title: entry.title,
    command: entry.installedPath ?? entry.command ?? '',
    args: [...entry.args],
    enabled: false,
  }
}

/**
 * Validation for the add/edit form. Besides shape and uniqueness, a draft may
 * not borrow a catalog id it does not earn: the id predicted from a title like
 * "Claude ACP" is `claude-acp`, and an agent saved under that id is treated as
 * the plan-backed Claude adapter wherever the command scan cannot see through a
 * wrapper — so the command must actually launch that catalog entry.
 */
export function validateDraft(
  draft: { id: string; title: string; command: string; args?: string[] },
  existingIds: readonly string[],
): string | null {
  if (!ID_RE.test(draft.id)) return 'Id must be a lowercase slug (a-z, 0-9, -).'
  if (existingIds.includes(draft.id)) return `An agent with id "${draft.id}" already exists.`
  if (!draft.title.trim()) return 'Title is required.'
  if (!draft.command.trim()) return 'Command is required.'
  const catalog = findAcpCatalogEntry(draft.id)
  if (catalog && !launchesAcpCatalogEntry(draft, catalog)) {
    return `Id "${draft.id}" belongs to ${catalog.title} (${catalog.command}); a custom agent needs its own id.`
  }
  return null
}

/** A label + monospace command + copy button (used for install / sign-in lines). */
function commandRow(label: string, command: string): HTMLElement {
  const code = el('code', { class: 'acp-cmd' }, command)
  const copy = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary acp-cmd-copy', title: 'Copy' },
    'Copy',
  )
  copy.addEventListener('click', () => {
    void navigator.clipboard.writeText(command)
  })
  return el(
    'div',
    { class: 'acp-cmd-row' },
    el('span', { class: 'acp-cmd-label' }, label),
    code,
    copy,
  )
}

/** Installed/running badge for a known agent, based on the last device scan. */
function detectedStatus(detected: DetectedAcpAgent | undefined): HTMLElement {
  const installed = detected?.installed ?? false
  const status = el('span', { class: `acp-known-status ${installed ? 'ok' : 'missing'}` })
  status.append(
    inlineStatus(
      installed ? 'ok' : 'idle',
      installed ? `installed${detected?.running ? ' · running' : ''}` : 'not installed',
    ),
  )
  return status
}

export function createAcpAgentsSection(
  api: ApiClient,
  opts: {
    /**
     * Render only the selected agent's form, with no legend, description, or
     * chip row of its own; the host drives the selection via `select`.
     */
    embedded?: boolean
    /** Fired after a refresh so an embedded host can rebuild its chip row. */
    onChanged?: () => void
    /**
     * Embedded only: omit this panel's own "Re-scan device" row. Set this when
     * the host already owns a single Re-scan action and drives `scan`/`reload`
     * itself, so an agent's open options don't show a second, narrower rescan
     * button nested inside them.
     */
    hideRescanAction?: boolean
  } = {},
): AcpAgentsSection {
  const embedded = opts.embedded ?? false
  let agents: AcpAgentConfig[] = []
  let detectedById = new Map<string, DetectedAcpAgent>()
  const knownById = new Map(KNOWN_ACP_AGENTS.map((k) => [k.id, k]))
  let registryDraft: AcpAgentConfig | undefined
  const registryBrowser = createAcpRegistryBrowser(api, (entry) => {
    registryDraft = registryToDraft(entry)
    renderForm()
  })

  // The selected chip. Empty until the first refresh picks a sensible default
  // (a configured agent if there is one, else the first known agent).
  let selected = ''

  const chipRow = el('div', { class: 'provider-chips', role: 'tablist' })
  const formHost = el('div', { class: 'provider-form-host' })
  const scanStatus = el('span', { class: 'key-status' })

  const rescanBtn = el(
    'button',
    { type: 'button', class: 'ui-btn ui-btn-secondary' },
    'Re-scan device',
  )
  rescanBtn.addEventListener('click', () => void scan())

  const root: HTMLElement = embedded
    ? el(
        'div',
        { class: 'provider-panel-embedded' },
        ...(opts.hideRescanAction
          ? []
          : [el('div', { class: 'provider-actions' }, rescanBtn, scanStatus)]),
        formHost,
      )
    : el(
        'fieldset',
        {},
        el('legend', {}, 'Agents on this device'),
        el(
          'p',
          { class: 'settings-fieldset-desc' },
          'Run a coding agent that is installed on this machine (Claude, Gemini CLI, ' +
            'Cursor, Codex) and drive it from Copse. Each agent is a separate program: ' +
            'install it with the command shown, then sign in. Agents you add appear in ' +
            'the model picker under their own heading. Open a folder first, since the ' +
            'agent works in that folder and its edits go through the review queue. Not ' +
            'available in remote SSH workspaces.',
        ),
        el('div', { class: 'provider-actions' }, rescanBtn, scanStatus),
        chipRow,
        formHost,
      )

  async function persist(next: AcpAgentConfig[]): Promise<void> {
    // Adopt the list only once it is saved: a declined confirmation would
    // otherwise leave an unsaved agent here, and "Add agent" would then
    // refuse to add it again as a duplicate.
    try {
      await api.settings.set('registeredAcpAgents', next)
    } catch (err) {
      // Cancelled in Copse's confirmation: nothing changed, nothing to report.
      if (isConfirmationDeclined(err)) return
      throw err
    }
    agents = next
    render()
  }

  async function scan(): Promise<void> {
    setInlineStatus(scanStatus, 'pending', 'Scanning…')
    scanStatus.className = 'key-status'
    try {
      const found = await api.acp.detectAgents()
      detectedById = new Map(found.map((agent) => [agent.id, agent]))
      const installed = found.filter((agent) => agent.installed).length
      if (installed) setInlineStatus(scanStatus, 'ok', `${String(installed)} installed`)
      else scanStatus.textContent = 'None installed yet'
      scanStatus.className = `key-status ${installed ? 'ok' : ''}`
    } catch {
      detectedById = new Map()
      setInlineStatus(scanStatus, 'error', 'Could not scan')
      scanStatus.className = 'key-status err'
    }
    // A fresh scan updates install/running badges. Re-render the chips, and the
    // open guidance form too. Custom drafts and configured editors have unsaved
    // fields that a late scan must not discard.
    renderChips()
    if (selected !== 'other' && !agents.some((a) => a.id === selected)) renderForm()
  }

  /** Chip keys in display order: known agents, then custom-configured, then "Add". */
  function chipKeys(): string[] {
    const ordered: string[] = KNOWN_ACP_AGENTS.map((k) => k.id)
    for (const a of agents) if (!ordered.includes(a.id)) ordered.push(a.id)
    ordered.push('other')
    return ordered
  }

  function chipLabel(key: string): string {
    if (key === 'other') return 'Add agent'
    return knownById.get(key)?.title ?? agents.find((a) => a.id === key)?.title ?? key
  }

  /** Land on the first configured agent when there is one, else the first known. */
  function defaultSelected(): string {
    const configured = chipKeys().find((k) => k !== 'other' && agents.some((a) => a.id === k))
    return configured ?? KNOWN_ACP_AGENTS[0]?.id ?? 'other'
  }

  function renderChips(): void {
    if (embedded) return
    clear(chipRow)
    for (const key of chipKeys()) {
      const chip = el(
        'button',
        { type: 'button', class: 'provider-chip', role: 'tab' },
        chipLabel(key),
      )
      chip.dataset['agent'] = key
      chip.classList.toggle('active', key === selected)
      if (key !== 'other' && agents.some((a) => a.id === key)) {
        chip.append(el('span', { class: 'provider-chip-dot', title: 'Added' }))
      }
      chip.addEventListener('click', () => {
        selected = key
        renderChips()
        renderForm()
      })
      chipRow.append(chip)
    }
  }

  function agentForm(options: {
    initial?: AcpAgentConfig
    draft?: AcpAgentConfig
    submitLabel: string
    onSubmit: (draft: AcpAgentConfig) => void
  }): HTMLElement {
    const isEdit = Boolean(options.initial)
    const idInput = el('input', {
      type: 'text',
      placeholder: 'gemini',
      autocomplete: 'off',
      ...(isEdit ? { readonly: true } : {}),
    })
    const titleInput = el('input', { type: 'text', autocomplete: 'off' })
    const commandInput = el('input', {
      type: 'text',
      placeholder: 'gemini',
      autocomplete: 'off',
    })
    const argsArea = el('textarea', {
      rows: '2',
      spellcheck: false,
      placeholder: 'one argument per line, e.g. --acp',
    })
    const envArea = el('textarea', {
      rows: '2',
      spellcheck: false,
      placeholder: 'KEY=value per line',
    })
    const enabledBox = el('input', { type: 'checkbox', checked: true })
    const imageGenerationBox = el('input', {
      type: 'checkbox',
      'data-testid': 'acp-image-generation',
    })
    const status = el('span', { class: 'key-status' })

    // Model picker: starts with just "Agent default"; "Detect models" probes the
    // agent (spawns it, opens a throwaway session) and fills in its choices.
    const DEFAULT_MODEL_LABEL = 'Agent default'
    const modelSelect = el('select', {})
    const detectModels = el(
      'button',
      { type: 'button', class: 'provider-secondary' },
      'Detect models',
    )
    const modelRow = el('div', { class: 'acp-model-row' }, modelSelect, detectModels)
    const modelStatus = el('span', { class: 'field-hint' })

    // Permission-mode picker (issue #607): the ACP session mode the agent starts
    // each session in. "Agent default" leaves the agent's own prompting alone
    // (sandboxed Claude presets still auto-relax to acceptEdits at spawn time —
    // that default only applies when this is unset). Filled by "Detect models".
    const DEFAULT_MODE_LABEL = 'Agent default'
    const modeSelect = el('select', {})
    const setModeOptions = (choices: AcpModeChoice[], selected: string): void => {
      modeSelect.replaceChildren(el('option', { value: '' }, DEFAULT_MODE_LABEL))
      for (const choice of choices) {
        modeSelect.append(
          el(
            'option',
            { value: choice.value, ...(choice.description ? { title: choice.description } : {}) },
            choice.label,
          ),
        )
      }
      // Preserve a saved value even if it isn't in the (not-yet-detected) list.
      if (selected && !choices.some((c) => c.value === selected)) {
        modeSelect.append(el('option', { value: selected }, `${selected} (saved)`))
      }
      modeSelect.value = selected
    }

    const values = options.initial ?? options.draft
    if (values) {
      idInput.value = values.id
      titleInput.value = values.title
      commandInput.value = values.command
      argsArea.value = formatArgsText(values.args)
      envArea.value = formatEnvText(values.env)
      enabledBox.checked = values.enabled
      imageGenerationBox.checked = acpAgentSupportsImageGeneration(values)
    }
    // Discovery cannot activate metadata. Enabling is a separate saved-config action.
    if (options.draft) enabledBox.disabled = true
    // Cached list persisted with the agent so the model picker can list models
    // without re-spawning; seeded from the saved config, refreshed by "Detect".
    let detectedModels: AcpModelChoice[] = options.initial?.availableModels ?? []
    // Probe time behind detectedModels, carried across a plain Save and stamped
    // fresh by "Detect models" so the background staleness check can age it out.
    let detectedModelsAt: number | undefined = options.initial?.modelsProbedAt
    const initialModel = options.initial?.model ?? ''
    modelSelect.append(el('option', { value: initialModel }, initialModel || DEFAULT_MODEL_LABEL))
    modelSelect.value = initialModel
    let detectedModes: AcpModeChoice[] = options.initial?.availablePermissionModes ?? []
    setModeOptions(detectedModes, options.initial?.permissionMode ?? '')
    const modelPicker = mountModelSelectPicker(modelSelect, {
      loadOptions: (current): Promise<ModelOption[]> => {
        const pickerOptions: ModelOption[] = [
          { value: '', label: DEFAULT_MODEL_LABEL, retention: ACP_RETENTION_NOTICE },
          ...detectedModels.map((choice) => ({
            value: choice.value,
            label: acpModelChoiceLabel(choice),
            group: 'Detected models',
            retention: ACP_RETENTION_NOTICE,
          })),
        ]
        // Preserve a saved value even if it isn't in the (not-yet-detected) list.
        if (current && !detectedModels.some((choice) => choice.value === current)) {
          pickerOptions.push({
            value: current,
            label: `${current} (saved)`,
            retention: ACP_RETENTION_NOTICE,
          })
        }
        return Promise.resolve(pickerOptions)
      },
      ariaLabel: 'Agent model',
      loadOnMount: false,
    })
    void modelPicker.refresh(initialModel)

    // Detection resolves the saved config, including its enablement. Checking
    // Enabled in an unsaved editor cannot authorize starting the agent.
    const canDetectModels = options.initial?.enabled === true
    detectModels.disabled = !canDetectModels
    if (!isEdit) modelStatus.textContent = 'Save the agent first, then detect its models.'
    else if (!canDetectModels)
      modelStatus.textContent = 'Enable and save the agent first, then detect its models.'
    detectModels.addEventListener('click', () => {
      if (!canDetectModels) return
      const id = idInput.value.trim()
      detectModels.disabled = true
      setInlineStatus(modelStatus, 'pending', 'Detecting… (starting the agent)')
      void api.acp
        .probeAgent(id)
        .then((probe) => {
          detectedModels = selectorChoicesAfterProbe(detectedModels, probe.models)
          detectedModes = selectorChoicesAfterProbe(detectedModes, probe.modes)
          // Refresh the option lists without selecting the agent's own current
          // default: an unset field means "agent default" and must keep meaning
          // that after a probe, or the session mode (or model) the agent
          // happened to be on when probed silently becomes this config's pinned
          // choice on the next Save — indistinguishable from the user actually
          // picking it, and wrong the moment that default stops suiting every
          // model the agent might run.
          if (probe.models) {
            void modelPicker.refresh(modelSelect.value)
          }
          if (probe.modes) {
            setModeOptions(probe.modes.choices, modeSelect.value)
          }
          // Persist immediately so the detected models/modes appear without a
          // separate Save. Merge onto the *saved* config (not the in-progress form
          // draft) so any unsaved field edits aren't clobbered, and skip the full
          // re-render so this form stays as the user left it.
          detectedModelsAt = Date.now()
          const saved = agents.find((candidate) => candidate.id === id)
          if (saved) {
            agents = upsertAgent(agents, {
              ...saved,
              ...(probe.models ? { availableModels: probe.models.choices } : {}),
              ...(probe.modes ? { availablePermissionModes: probe.modes.choices } : {}),
              // Every other selector the agent advertised (reasoning level, …),
              // cached so the composer picker can offer them without a re-probe.
              ...(probe.configOptions ? { availableConfigOptions: probe.configOptions } : {}),
              modelsProbedAt: detectedModelsAt,
            })
            void api.settings.set('registeredAcpAgents', agents)
          }
          const bits = [
            probe.models
              ? `${String(probe.models.choices.length)} models (agent default: ${probe.models.currentValue})`
              : 'no selectable models',
            probe.modes
              ? `${String(probe.modes.choices.length)} permission modes (agent default: ${probe.modes.currentValue})`
              : '',
          ].filter(Boolean)
          setInlineStatus(modelStatus, 'ok', `Detected ${bits.join(', ')}.`)
        })
        .catch(() => {
          setInlineStatus(modelStatus, 'error', 'Could not check this coding agent. Try again.')
        })
        .finally(() => {
          detectModels.disabled = !canDetectModels
        })
    })
    // For a new agent, predict the id from the title until the user edits id.
    let idEdited = isEdit || Boolean(options.draft)
    idInput.addEventListener('input', () => {
      idEdited = true
    })
    titleInput.addEventListener('input', () => {
      if (!idEdited) idInput.value = slugify(titleInput.value)
    })

    const submit = el('button', { type: 'button', class: 'provider-save' }, options.submitLabel)
    submit.addEventListener('click', () => {
      const id = idInput.value.trim()
      const args = parseArgsText(argsArea.value)
      const draft = { id, title: titleInput.value.trim(), command: commandInput.value.trim(), args }
      const existingIds = isEdit ? [] : agents.map((a) => a.id)
      const error = validateDraft(draft, existingIds)
      if (error) {
        setInlineStatus(status, 'error', error)
        status.className = 'key-status err'
        return
      }
      const env = parseEnvText(envArea.value)
      const model = modelSelect.value.trim()
      const permissionMode = modeSelect.value.trim()
      options.onSubmit({
        id,
        title: draft.title,
        command: draft.command,
        ...(args.length ? { args } : {}),
        ...(Object.keys(env).length ? { env } : {}),
        ...(model ? { model } : {}),
        ...(detectedModels.length ? { availableModels: detectedModels } : {}),
        ...(detectedModels.length && detectedModelsAt !== undefined
          ? { modelsProbedAt: detectedModelsAt }
          : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(detectedModes.length ? { availablePermissionModes: detectedModes } : {}),
        // Changing image routing must retain the agent's existing confines and selectors.
        ...(values?.sandbox !== undefined ? { sandbox: values.sandbox } : {}),
        ...(values?.configOptions ? { configOptions: values.configOptions } : {}),
        ...(values?.availableConfigOptions
          ? { availableConfigOptions: values.availableConfigOptions }
          : {}),
        imageGeneration: imageGenerationBox.checked,
        enabled: options.draft ? false : enabledBox.checked,
      })
    })

    const fields = el(
      'div',
      { class: 'acp-agent-fields' },
      retentionNotice(options.initial),
      el('label', {}, 'Id', idInput),
      el('label', {}, 'Title', titleInput),
      el('label', {}, 'Command', commandInput),
      el('label', {}, 'Arguments', argsArea),
      el('label', {}, 'Environment', envArea),
      el('label', {}, 'Model', modelRow, modelStatus),
      el(
        'label',
        { class: 'acp-permission-mode-field' },
        'Permission mode',
        modeSelect,
        el(
          'span',
          { class: 'field-hint' },
          'How much the agent asks before it acts. Leave this on Agent default ' +
            'unless you want to loosen or tighten its own prompts.',
        ),
      ),
      el('label', { class: 'checkbox-label' }, enabledBox, ' Enabled (shown in the model picker)'),
      el(
        'div',
        { class: 'acp-image-generation-field' },
        el('label', { class: 'checkbox-label' }, imageGenerationBox, ' Use for image generation'),
        el(
          'p',
          { class: 'field-hint' },
          'Enable only if this agent can generate bitmap images. Copse tries Codex first, then other enabled image agents. Their own usage limits apply. API fallback asks before using your key.',
        ),
      ),
      ...(options.initial?.id.startsWith('registry-')
        ? [
            el(
              'p',
              { class: 'field-hint' },
              'Unverified custom agent. Enabling authorizes Copse to start this command, including model detection. ' +
                'Review its arguments and publisher requirements first.',
            ),
          ]
        : []),
    )
    const actions = el('div', { class: 'provider-actions provider-form-footer' }, submit, status)
    return el('div', { class: 'acp-agent-form' }, fields, actions)
  }

  /** Preinstall guidance + one-click add for a known agent that isn't configured yet. */
  function knownForm(known: KnownAcpAgent): HTMLElement {
    const detected = detectedById.get(known.id)
    const installed = detected?.installed ?? false
    const form = el(
      'div',
      { class: 'provider-form' },
      el('h4', { class: 'provider-form-title' }, known.title, detectedStatus(detected)),
    )
    if (!installed && known.install) form.append(commandRow('Install', known.install))
    if (known.setup) form.append(commandRow('Sign in', known.setup))
    if (known.note) {
      const note = el('p', { class: 'field-hint acp-known-agent-note' })
      setInlineMarkdown(note, known.note)
      form.append(note)
    }
    if (known.docsUrl) {
      form.append(
        el(
          'p',
          { class: 'field-hint' },
          el(
            'a',
            { href: known.docsUrl, target: '_blank', rel: 'noopener noreferrer' },
            'Documentation',
          ),
        ),
      )
    }
    form.append(retentionNotice(known))
    const add = el('button', { type: 'button', class: 'provider-save' }, 'Add to my agents')
    add.addEventListener('click', () => {
      selected = known.id
      void persist(upsertAgent(agents, knownToConfig(known)))
    })
    form.append(el('div', { class: 'provider-actions provider-form-footer' }, add))
    return form
  }

  /** Editable card for a configured agent (known preset or a custom entry). */
  function configuredForm(agent: AcpAgentConfig): HTMLElement {
    const known = knownById.get(agent.id)
    const remove = el('button', { type: 'button', class: 'provider-delete' }, 'Remove')
    remove.addEventListener('click', () => {
      // A custom agent's chip disappears on removal, so fall back to the default
      // selection; a known agent keeps its chip (its guidance form returns).
      if (!knownById.has(agent.id)) selected = ''
      void persist(removeAgent(agents, agent.id))
    })
    const card = el(
      'div',
      { class: 'acp-agent-card' },
      el(
        'div',
        { class: 'acp-agent-card-head' },
        el('strong', {}, agent.title),
        ...(known ? [detectedStatus(detectedById.get(known.id))] : []),
        remove,
      ),
    )
    // Keep install/sign-in guidance to hand even after adding a known agent.
    if (known) {
      const installed = detectedById.get(known.id)?.installed ?? false
      if (!installed && known.install) card.append(commandRow('Install', known.install))
      if (known.setup) card.append(commandRow('Sign in', known.setup))
    }
    card.append(
      agentForm({
        initial: agent,
        submitLabel: 'Save',
        onSubmit: (draft) => void persist(upsertAgent(agents, draft)),
      }),
    )
    return card
  }

  /** The "Add agent" chip: a blank form for any ACP-speaking command. */
  function addForm(): HTMLElement {
    return el(
      'div',
      { class: 'provider-form' },
      el('h4', { class: 'provider-form-title' }, 'Add a custom agent'),
      registryBrowser,
      el(
        'p',
        { class: 'field-hint' },
        'Add any agent program installed on this machine that Copse can drive. ' +
          'Give it a name, the command that launches it, and the arguments it ' +
          'needs to start in agent mode.',
      ),
      ...(registryDraft
        ? [
            el(
              'p',
              { class: 'field-hint acp-registry-draft-note' },
              'Unverified registry draft. Review the command and arguments; install and authenticate separately. ' +
                'Adding leaves it disabled. Selecting Enabled authorizes Copse to start this command, including model detection. ' +
                'Custom agents have no Copse sandbox profile unless you configure one. No registry permissions are imported.',
            ),
          ]
        : []),
      agentForm({
        ...(registryDraft ? { draft: registryDraft } : {}),
        submitLabel: 'Add agent',
        onSubmit: (draft) => {
          registryDraft = undefined
          selected = draft.id
          void persist(upsertAgent(agents, draft))
        },
      }),
    )
  }

  function renderForm(): void {
    clear(formHost)
    if (selected === 'other') {
      formHost.append(addForm())
      return
    }
    const configured = agents.find((a) => a.id === selected)
    if (configured) {
      formHost.append(configuredForm(configured))
      return
    }
    const known = knownById.get(selected)
    if (known) formHost.append(knownForm(known))
  }

  function render(): void {
    // Keep the selection valid as agents are added/removed (or on first paint).
    // An embedded panel takes its selection from the host, which may name a
    // provider that has no agent at all, so leave an unknown id unresolved.
    if (!embedded && selected !== 'other' && !chipKeys().includes(selected)) {
      selected = defaultSelected()
    }
    renderChips()
    renderForm()
    opts.onChanged?.()
  }

  async function reloadAgents(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return
    try {
      const values = await api.settings.get('registeredAcpAgents')
      if (signal?.aborted) return
      agents = parseAcpAgentConfigs(values)
    } catch {
      agents = []
    }
  }

  // "Just works" setup: detect clients, install/upgrade npm adapters (behind the
  // package firewall), register the Claude/Cursor/Codex presets, and cache their models.
  // Runs once per tab open; idempotent, best-effort, and never throws to the UI.
  async function autoSetup(): Promise<void> {
    try {
      const result = await api.acp.autoSetup()
      if (
        result.installed.length ||
        result.upgraded.length ||
        result.registered.length ||
        result.modelsDetected.length
      ) {
        await reloadAgents()
        render()
        await scan()
        const bits = [
          result.installed.length ? `installed ${String(result.installed.length)}` : '',
          result.upgraded.length ? `updated ${String(result.upgraded.length)}` : '',
          result.registered.length ? `added ${String(result.registered.length)}` : '',
          // Only worth calling out when nothing was installed/updated/added (a pure model refresh).
          !result.installed.length &&
          !result.upgraded.length &&
          !result.registered.length &&
          result.modelsDetected.length
            ? `detected models for ${String(result.modelsDetected.length)}`
            : '',
        ].filter(Boolean)
        if (bits.length) {
          setInlineStatus(scanStatus, 'ok', `Presets ready (${bits.join(', ')})`)
          scanStatus.className = 'key-status ok'
        }
      }
    } catch {
      /* best-effort — the manual known-agents list still works */
    }
  }

  async function refresh(): Promise<void> {
    await reloadAgents()
    render()
    await scan()
    await autoSetup()
  }

  function agentIds(): string[] {
    return chipKeys().filter((key) => key !== 'other')
  }

  function labelFor(id: string): string | null {
    return agentIds().includes(id) ? chipLabel(id) : null
  }

  function isConfigured(id: string): boolean {
    return agents.some((agent) => agent.id === id)
  }

  function select(id: string): void {
    selected = id
    renderForm()
  }

  async function reload(signal?: AbortSignal): Promise<void> {
    await reloadAgents(signal)
    if (!signal?.aborted) render()
  }

  return { root, refresh, reload, scan, agentIds, labelFor, isConfigured, select }
}
