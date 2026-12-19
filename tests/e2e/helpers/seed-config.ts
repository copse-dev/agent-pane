import type { AgentProfile } from '../../../src/shared/agent-profiles.ts'
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  existsSync,
  copyFileSync,
  readFileSync,
  appendFileSync,
  readdirSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { e2eGitBranch } from './e2e-env.ts'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Message } from '../../../src/shared/types/index.ts'
import { isRecord } from '@copse/std/unknown-value.ts'
import { safeJsonParse } from '@copse/std/safe-json.ts'
import { parseMessageValue } from '../../../packages/thread-store/src/thread-boundary.ts'
import { PRODUCT_ANNOUNCEMENTS } from '../../../src/renderer/product-announcements.ts'
import { USAGE_EVENTS_DIR, type UsageEvent } from '../../../src/shared/usage/usage-event.ts'
import { THREAD_ACTION_LEDGER_FILE } from '../../../src/shared/threads/action-assessment.ts'
import {
  supervisedTaskMetaSchema,
  type SupervisedTaskMeta,
} from '../../../src/shared/supervisor/task-schema.ts'
import type { AcpAgentConfig } from '../../../src/shared/types/acp.ts'
import { explodeThread } from '../../../src/shared/threads/fold.ts'
import {
  SPINE_SCHEMA_VERSION,
  serializeSpine,
  serializeSpineLine,
  type SpineHookRunLine,
} from '../../../src/shared/threads/spine-schema.ts'
import { copseDataRoot, copseUserDataDir } from '../../../src/main/services/storage/copse-paths.ts'
import { ACP_CANCELLED_TOOL_CALL_RESULT } from '../../../src/main/services/acp/acp-turn-recovery.ts'
import { isMandatoryWriteDenyMountPath } from '../../../src/main/project-sandbox/mandatory-write-deny.ts'
import { EXPERIMENTAL_FIRST_PARTY_PLUGIN_IDS } from '../../../packages/agent/src/plugins/first-party-plugins.ts'
import { removeE2eTree } from './remove-tree.ts'

const USER_DATA = copseUserDataDir()
const CONFIG_PATH = join(USER_DATA, 'config.json')
const PENDING_CONFIG_PATH = join(USER_DATA, '.e2e-pending-config.json')
const SETTINGS_PATH = join(USER_DATA, 'settings.json')
const PENDING_SETTINGS_PATH = join(USER_DATA, '.e2e-pending-settings.json')
const PENDING_LAST_RUN_PATH = join(USER_DATA, '.e2e-pending-last-run.json')
// A developer may have LM Studio listening on the product's default port. E2E
// must not discover or query that real service unless a fixture explicitly
// supplies its own localServerUrl through the supported settings surface.
const E2E_UNREACHABLE_LM_STUDIO_URL = 'http://127.0.0.1:1/v1'

/**
 * Plugins the host turns off on a profile with no `pluginDisabled` list — the
 * same experimental-manifest set `plugin-service.ts` seeds, imported rather than
 * copied so a new experiment can never be left on in e2e while a fresh install
 * has it off. Seeding the list explicitly means a fixture never depends on the
 * host's own seed having run.
 */
const DEFAULT_DISABLED_PLUGIN_IDS: readonly string[] = EXPERIMENTAL_FIRST_PARTY_PLUGIN_IDS

export function writeSeedSupervisedTask(task: SupervisedTaskMeta): void {
  const validated = supervisedTaskMetaSchema.parse(task)
  const dir = join(e2eWorkspaceDir(), validated.projectId, 'tasks', validated.taskId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(validated, null, 2)}\n`, 'utf8')
}

/** The `pluginDisabled` list that leaves exactly `enabled` on, defaults otherwise. */
function pluginDisabledSeed(enabled: readonly string[]): string[] {
  return DEFAULT_DISABLED_PLUGIN_IDS.filter((id) => !enabled.includes(id))
}

const sha256 = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex')

/** New-format chat-store root; mirrors `thread-store.ts` (COPSE_WORKSPACE_DIR override). */
export function e2eWorkspaceDir(): string {
  const override = process.env['COPSE_WORKSPACE_DIR']?.trim()
  return override && override.length > 0 ? override : join(USER_DATA, 'workspace')
}

/** Remove a rebuildable per-project thread catalog after an app relaunch. */
export function invalidateThreadCatalog(projectId: string): void {
  rmSync(join(e2eWorkspaceDir(), projectId, 'catalog.jsonl'), { force: true })
}

/** Consumed by `tests/e2e/electron-shell/apply-seed-config.cjs` after shutdown. */
const REMOVE_PROJECT_MARKER = '.e2e-remove-project'
const RESET_THREAD_INDEX_MARKER = '.e2e-reset-thread-index'
/** The thread index the running app holds open; never unlinked while it runs. */
const THREAD_INDEX_FILES = new Set([
  '.thread-index.sqlite',
  '.thread-index.sqlite-wal',
  '.thread-index.sqlite-shm',
  '.thread-index.sqlite-journal',
])

/**
 * Remove a fixture project's thread store (`workspace/<projectId>/`) without
 * unlinking the SQLite thread index the running app may still hold open.
 *
 * This only leaves a one-shot marker. If a later {@link writeSeedConfig} seeds
 * the project again, it clears the old thread files at once and the index is
 * reset after shutdown, as for any reseed. Otherwise the e2e launcher removes
 * the whole directory after the outgoing app has exited, before the next one
 * opens its stores. Use it instead of deleting the directory directly, which
 * `resetUserData()` deliberately does not do.
 */
export function removeProjectStoreOnRelaunch(projectId: string): void {
  const dir = join(e2eWorkspaceDir(), projectId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, REMOVE_PROJECT_MARKER), '')
}

/** {@link removeProjectStoreOnRelaunch} for every project store currently on disk. */
export function removeAllProjectStoresOnRelaunch(): void {
  // No workspace yet means no stores. Any other read failure throws, so a case
  // never launches on stores it failed to mark.
  const root = e2eWorkspaceDir()
  if (!existsSync(root)) return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) removeProjectStoreOnRelaunch(entry.name)
  }
}

/** A reseed of a project marked for removal starts from no old threads. */
function clearMarkedProjectForReseed(projectId: string): void {
  const dir = join(e2eWorkspaceDir(), projectId)
  if (!existsSync(join(dir, REMOVE_PROJECT_MARKER))) return
  for (const entry of readdirSync(dir)) {
    if (THREAD_INDEX_FILES.has(entry) || entry === RESET_THREAD_INDEX_MARKER) continue
    removeE2eTree(join(dir, entry))
  }
}

/** Agent Plugins discovery root; mirrors `userPluginsRoot()` (COPSE_PLUGINS_DIR). */
export function e2ePluginsDir(): string {
  const override = process.env['COPSE_PLUGINS_DIR']?.trim()
  return override && override.length > 0 ? override : join(homedir(), '.copse', 'plugins')
}

/** The canonical `$schema` a conformant plugin manifest declares (Agent Plugins §5.2). */
export const AGENT_PLUGIN_SCHEMA =
  'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' as const

/**
 * Write one Agent Plugins package into the e2e discovery root.
 *
 * `manifest` is written verbatim so a spec can seed a *deliberately malformed*
 * package — proving discovery isolates its failures needs a bad neighbour, and
 * a helper that only emits valid JSON could not express one.
 */
export function seedAgentPlugin(
  dirName: string,
  manifest: Record<string, unknown> | string,
  extras: { skill?: string; mcp?: Record<string, unknown> | string } = {},
): string {
  const pluginRoot = join(e2ePluginsDir(), dirName)
  mkdirSync(pluginRoot, { recursive: true })
  writeFileSync(
    join(pluginRoot, 'plugin.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2),
    'utf8',
  )
  if (extras.skill !== undefined) {
    const skillDir = join(pluginRoot, 'skills', extras.skill)
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      `---\nname: ${extras.skill}\ndescription: An e2e fixture skill.\n---\n\nFixture.\n`,
      'utf8',
    )
  }
  if (extras.mcp !== undefined) {
    writeFileSync(
      join(pluginRoot, 'mcp.json'),
      typeof extras.mcp === 'string' ? extras.mcp : JSON.stringify(extras.mcp, null, 2),
      'utf8',
    )
  }
  return pluginRoot
}

/** Clear the discovery root so one spec's fixtures cannot leak into another. */
export function resetAgentPlugins(): void {
  removeE2eTree(e2ePluginsDir())
}

// Fixtures embed loose thread JSON where messages/tool-calls may omit fields the
// real store explode path requires (`toolCalls`, tool `result`). Fill those in
// so the seed matches what the app would have persisted.
function normalizeMessage(msg: unknown): Message {
  if (!isRecord(msg)) throw new Error('Seeded message must be an object')
  const toolCalls: unknown[] = Array.isArray(msg['toolCalls']) ? msg['toolCalls'] : []
  const normalized = parseMessageValue({
    ...msg,
    toolCalls: toolCalls.map(normalizeToolCall),
  })
  if (normalized === null) throw new Error('Seeded message has invalid persisted fields')
  return normalized
}

function normalizeToolCall(tc: unknown): Record<string, unknown> {
  if (!isRecord(tc)) throw new Error('Seeded tool call must be an object')
  const out: Record<string, unknown> = {
    ...tc,
    result: tc['result'] === undefined ? null : tc['result'],
  }
  const sub = tc['subagent']
  if (sub !== undefined) {
    if (!isRecord(sub)) throw new Error('Seeded subagent must be an object')
    const subMessages: unknown[] = Array.isArray(sub['messages']) ? sub['messages'] : []
    out['subagent'] = {
      ...sub,
      messages: subMessages.map(normalizeMessage),
    }
  }
  return out
}

/**
 * Write one seeded thread as a self-contained new-format directory under
 * `COPSE_WORKSPACE_DIR/<projectId>/<threadId>/` (issue #644), using the same
 * explode/spine logic the app persists with. The catalog is intentionally not
 * written — the store rebuilds it from the thread dirs on first read.
 */
function seedThreadDir(projectId: string, thread: unknown): void {
  if (!isRecord(thread) || typeof thread['id'] !== 'string') {
    throw new Error('Seeded thread must have a string id')
  }
  const { messages, ...rest } = thread
  // `usage` is REQUIRED by the thread store's meta decoder: `parseUsage`
  // (shared/threads/thread-boundary.ts) returns null when it is missing, which
  // nulls the whole `ThreadMeta`, so `readMeta` drops the thread from the
  // project's catalog. A fixture that omits it therefore seeds a thread the app
  // silently never lists — the spec opens a blank "New Thread" and times out on
  // an element that was never going to render, with nothing naming the cause.
  // Most fixtures pass `usage` by hand; defaulting it here means the ones that
  // forget cannot reintroduce that trap. An explicit `usage` still wins.
  const meta = { usage: { inputTokens: 0, outputTokens: 0 }, ...rest }
  const messageValues: unknown[] = Array.isArray(messages) ? messages : []
  const normalized = messageValues.map(normalizeMessage)
  const dir = join(e2eWorkspaceDir(), projectId, thread['id'])
  removeE2eTree(dir)
  mkdirSync(dir, { recursive: true })
  const { spine, files } = explodeThread(normalized, sha256)
  for (const file of files) {
    const full = join(dir, file.ref)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, file.contents)
  }
  writeFileSync(join(dir, 'events.jsonl'), serializeSpine(spine))
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta)}\n`)
}

/**
 * Drop-in replacement for the fixtures' `writeFileSync(CONFIG_PATH, …)`: any
 * `threads:<projectId>` array in the config is routed to the filesystem-native
 * thread store the app now reads; everything else stays in `config.json`.
 */
/**
 * Pin seeded projects to the shared checkout unless the fixture asked for
 * isolation. Specs point projects at real Git repositories — usually
 * `process.cwd()`, this repo — and assert against files, Changes, terminals,
 * and diffs in that checkout. Under the product default (`always`) a blank
 * thread would cut a full worktree of it on the first message, moving the very
 * files the spec inspects. A spec exercising isolation seeds `worktreeMode`
 * explicitly and this leaves it alone.
 */
function pinSeededProjectCheckouts(projects: unknown): void {
  if (!Array.isArray(projects)) return
  for (const project of projects) {
    if (isRecord(project) && !Object.hasOwn(project, 'worktreeMode')) {
      project['worktreeMode'] = 'never'
    }
  }
}

export function writeSeedConfig(
  config: Record<string, unknown>,
  options: { preserveProductWorktreeDefault?: boolean } = {},
): void {
  mkdirSync(USER_DATA, { recursive: true })
  const remaining: Record<string, unknown> = {}
  const seededProjectIds = new Set<string>()
  for (const [key, value] of Object.entries(config)) {
    const match = /^threads:(.+)$/.exec(key)
    const projectId = match?.[1]
    if (projectId !== undefined && Array.isArray(value)) {
      seededProjectIds.add(projectId)
      clearMarkedProjectForReseed(projectId)
      for (const thread of value) {
        seedThreadDir(projectId, thread)
      }
    } else {
      if (key === 'projects' && options.preserveProductWorktreeDefault !== true) {
        pinSeededProjectCheckouts(value)
      }
      remaining[key] = value
    }
  }
  const serialized = JSON.stringify(remaining)
  writeFileSync(CONFIG_PATH, serialized, 'utf8')
  // The running app can flush its old config while reloadSession closes it.
  // The test-only launcher consumes this copy before the replacement boots.
  writeFileSync(PENDING_CONFIG_PATH, serialized, 'utf8')
  // The app process that exists before a fixture calls reloadSession() can
  // already have created an empty derived catalog. Remove it after writing the
  // seed so the replacement process rebuilds from the thread directories.
  for (const projectId of seededProjectIds) {
    invalidateThreadCatalog(projectId)
    // Do not unlink a SQLite database while the outgoing app still has it open.
    // The e2e launcher consumes this marker after shutdown, before opening stores.
    const projectDir = join(e2eWorkspaceDir(), projectId)
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, RESET_THREAD_INDEX_MARKER), '')
  }
}

/**
 * Seed how the previous run ended (`src/main/services/last-run.ts`), which
 * decides whether the launch continues turns left running. Applied by the e2e
 * launcher after the outgoing app has written its own record.
 */
export function seedLastRun(record: { startedAt: number; ended?: 'quit' | 'update' }): void {
  mkdirSync(USER_DATA, { recursive: true })
  writeFileSync(PENDING_LAST_RUN_PATH, JSON.stringify(record), 'utf8')
}

export function resetUserData(): void {
  rmSync(PENDING_CONFIG_PATH, { force: true })
  rmSync(PENDING_SETTINGS_PATH, { force: true })
  rmSync(PENDING_LAST_RUN_PATH, { force: true })
  rmSync(CONFIG_PATH, { force: true })
  rmSync(SETTINGS_PATH, { force: true })
  removeE2eTree(USAGE_EVENTS_PATH)
  rmSync(THREAD_ACTION_LEDGER_PATH, { force: true })
  writeSettings({})
}

/** The Needs action assessment ledger, which has its own file beside config.json. */
const THREAD_ACTION_LEDGER_PATH = join(USER_DATA, THREAD_ACTION_LEDGER_FILE)

export function seedThreadActionLedger(ledger: Record<string, unknown>): void {
  mkdirSync(USER_DATA, { recursive: true })
  writeFileSync(THREAD_ACTION_LEDGER_PATH, JSON.stringify(ledger), 'utf8')
}

/** The usage ledger directory under userData; see `USAGE_EVENTS_DIR`. */
const USAGE_EVENTS_PATH = join(USER_DATA, USAGE_EVENTS_DIR)

/** Copse's own `mcp.json` under userData — a *user* MCP source, not a project one. */
const USER_MCP_PATH = join(USER_DATA, 'mcp.json')

/**
 * Seed the user-owned MCP config. Deliberately writes the userData copy rather
 * than `~/.cursor/mcp.json`: the latter is the developer's real file, and an
 * e2e that edits it would both leak their servers into the run and risk leaving
 * fixture servers behind in it.
 */
export function seedUserMcpConfig(servers: Record<string, unknown>): void {
  mkdirSync(USER_DATA, { recursive: true })
  writeFileSync(USER_MCP_PATH, JSON.stringify({ mcpServers: servers }, null, 2), 'utf8')
}

export function resetUserMcpConfig(): void {
  rmSync(USER_MCP_PATH, { force: true })
}

/** `~/.cursor/hooks.json` — mirrors `userHooksConfigPath()` in hooks/cursor-adapter.ts. */
const USER_CURSOR_HOOKS_PATH = join(homedir(), '.cursor', 'hooks.json')
const USER_CURSOR_HOOKS_BACKUP = `${USER_CURSOR_HOOKS_PATH}.e2e-backup`

/**
 * Seed a user-scope Cursor `hooks.json` for the Sources → Hooks e2e. Any real
 * file at that path is backed up first; call {@link restoreUserCursorHooks}
 * in `after` to put it back (or remove the seeded one).
 */
export function seedUserCursorHooks(config: unknown): void {
  mkdirSync(dirname(USER_CURSOR_HOOKS_PATH), { recursive: true })
  if (existsSync(USER_CURSOR_HOOKS_PATH) && !existsSync(USER_CURSOR_HOOKS_BACKUP)) {
    copyFileSync(USER_CURSOR_HOOKS_PATH, USER_CURSOR_HOOKS_BACKUP)
  }
  const contents = typeof config === 'string' ? config : JSON.stringify(config, null, 2)
  writeFileSync(USER_CURSOR_HOOKS_PATH, contents, 'utf8')
}

/** Undo {@link seedUserCursorHooks}: restore the backup or remove the seeded file. */
export function restoreUserCursorHooks(): void {
  if (existsSync(USER_CURSOR_HOOKS_BACKUP)) {
    copyFileSync(USER_CURSOR_HOOKS_BACKUP, USER_CURSOR_HOOKS_PATH)
    rmSync(USER_CURSOR_HOOKS_BACKUP, { force: true })
  } else {
    rmSync(USER_CURSOR_HOOKS_PATH, { force: true })
  }
}

/** Fresh profile that triggers the first-run onboarding wizard. */
export function seedOnboardingFixture(extra: Record<string, unknown> = {}): void {
  resetUserData()
  writeSettings({ onboardingCompleted: false, ...extra })
}

/**
 * The settings.json currently on disk, for asserting what a flow persisted
 * (read after the app wrote — the file is the source of truth the next launch
 * will see).
 */
export function readSeededSettings(): Record<string, unknown> {
  const settings = safeJsonParse(readFileSync(SETTINGS_PATH, 'utf8'))
  if (!isRecord(settings)) throw new Error('Seeded settings must be a JSON object')
  return settings
}

/**
 * Settings every seeded profile starts from, for specs that write
 * `settings.json` themselves instead of calling {@link writeSettings}.
 * Concise threads is on by default, but most specs assert on the tool cards and
 * reasoning it hides for models above its gate, so seed the user's opt-out with
 * its migration marker set (launch would otherwise clear it); a spec that wants
 * the concise view passes `conciseThreadsEnabled: true`. Every seeded profile is
 * an existing user, so the shipped announcements' modal is acknowledged to keep
 * it off screens that are about something else.
 *
 * Auto-archive is off (`0`, the user's own "disable" choice in Settings →
 * Storage). Fixture threads carry fixed timestamps, so under the three-day
 * default whether a seeded thread shows the "Finished with this thread?" review
 * would depend on the wall clock on the day the suite runs, not on the fixture.
 * A spec exercising archival passes `autoArchiveAfterDays: undefined` to get the
 * product default, or an explicit delay.
 */
export const E2E_SETTINGS_BASELINE = {
  conciseThreadsEnabled: false,
  conciseThreadsDefaultMigrated: true,
  acknowledgedProductAnnouncements: PRODUCT_ANNOUNCEMENTS.map((entry) => entry.id),
  autoArchiveAfterDays: 0,
  // Off by default in the app; on here so specs keep crossing the real
  // protected review surface (`acceptProtectedPrompt`).
  protectedConfirmationsEnabled: true,
} as const

export function writeSettings(settings: Record<string, unknown>): void {
  mkdirSync(USER_DATA, { recursive: true })
  // Pin appearance so reference screenshots are deterministic. Most fixtures
  // keep tint off so existing shots do not inherit first-run appearance changes;
  // individual specs can override via `settings`.
  const serialized = JSON.stringify({
    onboardingCompleted: true,
    theme: 'dark',
    uiTintStrength: 'off',
    localServerUrl: E2E_UNREACHABLE_LM_STUDIO_URL,
    ...E2E_SETTINGS_BASELINE,
    ...settings,
  })
  writeFileSync(SETTINGS_PATH, serialized, 'utf8')
  // The outgoing app can persist its old settings during reloadSession().
  // Restore the fixture once in the test launcher after shutdown completes.
  writeFileSync(PENDING_SETTINGS_PATH, serialized, 'utf8')
}

/** Pin Electron window size for deterministic e2e reference screenshots. Call before reloadSession(). */
export function seedE2eViewport(
  bounds: { width: number; height: number } = { width: 1280, height: 800 },
  settings: Record<string, unknown> = {},
): void {
  writeSettings({ windowBounds: bounds, ...settings })
}

/**
 * Fixed-path workspace for specs that need *a* project but not *this* repo.
 *
 * `seedEmptyProject(process.cwd(), …)` opens the checkout itself, and the
 * checkout leaks into captures in ways that change per run: the Changes rail
 * lists whatever CI has re-rendered under `tests/e2e/screenshots/`, the
 * `@`-mention picker searches the real file tree, and the pre-send context
 * estimate (the wheel beside the model picker) counts the real `AGENTS.md` and
 * skills, so an unrelated docs edit nudges every wheel from 10% to 11%.
 *
 * This tree lives under the OS temp dir with a fixed leaf name (the titlebar
 * shows the folder name), carries a handful of plain files so pickers and the
 * explorer have something to show, and is a git repository with one commit made
 * at a fixed date so its status is clean and its history identical everywhere.
 * It is rebuilt from scratch on every call: a previous spec's shell may have
 * written into it.
 */
export const E2E_WORKSPACE_ROOT = join(tmpdir(), 'copse-e2e', 'workspace')

const E2E_WORKSPACE_FILES: Record<string, string> = {
  'README.md': '# Workspace\n\nA small fixed project for Copse end-to-end specs.\n',
  'src/index.ts': "import { greet } from './greeting.ts'\n\nconsole.log(greet('world'))\n",
  'src/greeting.ts':
    'export function greet(name: string): string {\n  return `Hello, ${name}!`\n}\n',
  'scripts/shell-check.ts': "console.log('shell check ok')\n",
  'docs/shell-permissions.md': '# Shell permissions\n\nCommands prompt before running.\n',
  'docs/notes.md': '# Notes\n\n- keep fixtures small\n',
}

/** Commit date for the fixture's one commit; fixed so the hash never moves. */
export const E2E_WORKSPACE_COMMIT_DATE = '2026-01-01T00:00:00Z'

export function seedStableWorkspace(
  options: { files?: Record<string, string>; root?: string } = {},
): string {
  const root = options.root ?? E2E_WORKSPACE_ROOT
  removeE2eTree(root)
  mkdirSync(root, { recursive: true })
  for (const [relative, content] of Object.entries({ ...E2E_WORKSPACE_FILES, ...options.files })) {
    const target = join(root, relative)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
  const git = (...args: string[]): Buffer =>
    execFileSync('git', args, {
      cwd: root,
      stdio: 'pipe',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: E2E_WORKSPACE_COMMIT_DATE,
        GIT_COMMITTER_DATE: E2E_WORKSPACE_COMMIT_DATE,
      },
    })
  git('init', '-q')
  git('config', 'user.email', 'e2e@example.com')
  git('config', 'user.name', 'E2E')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'init.defaultBranch', 'main')
  git('add', '.')
  git('commit', '-q', '-m', 'baseline')
  git('branch', '-M', 'main')
  return root
}

/** Workspace + pinned theme for the preload boot-theme e2e (#41). */
export function seedThemeBootFixture(workspaceRoot: string, theme: 'light' | 'dark'): void {
  resetUserData()
  writeSeedConfig({
    projects: [{ id: 'p1', path: workspaceRoot, name: 'workspace' }],
    activeProjectId: 'p1',
  })
  writeSettings({ theme, uiTintStrength: 'off' })
}

/**
 * User message with an attached screenshot data URL so the thread panel can
 * exercise click-to-expand without driving the composer paste path.
 */
export function seedMessageImageFixture(
  workspaceRoot: string,
  imageDataUrl: string,
  options?: { roadmapPlansEnabled?: boolean },
): void {
  const projectId = 'e2e-image-expand-project'
  const threadId = 'e2e-image-expand-thread'
  mkdirSync(USER_DATA, { recursive: true })
  const seedConfig: Record<string, unknown> = {
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Screenshot attachment expand',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-image',
            role: 'user',
            content: 'Here is the screenshot from the failing UI.',
            images: [imageDataUrl],
            attachments: [
              {
                kind: 'file',
                label: 'running-tests.diff',
                content:
                  'diff --git a/src/tests.ts b/src/tests.ts\n- expect(status).toBe("idle")\n+ expect(status).toBe("running")\n',
              },
            ],
            toolCalls: [],
            createdAt: Date.now(),
          },
          {
            id: 'msg-assistant-ack',
            role: 'assistant',
            content: 'Got the screenshot — I will inspect it.',
            toolCalls: [],
            createdAt: Date.now() + 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  }
  seedConfig['pluginDisabled'] = pluginDisabledSeed(
    options?.roadmapPlansEnabled ? ['copse.roadmap-plans'] : [],
  )
  writeSeedConfig(seedConfig)
}

/** Layout for three-pane reference screenshots. Call before reloadSession(). */
export function seedE2eThreePaneLayout(
  overrides: Partial<{
    projectsPaneWidth: number
    filesPaneWidth: number
    fileTreeWidth: number
  }> = {},
): void {
  writeSettings({
    layout: {
      projectsPaneWidth: 260,
      filesPaneWidth: 480,
      fileTreeWidth: 200,
      ...overrides,
    },
  })
}

/** SSH workspace settings for remote-folder / SSH settings UI e2e specs. */
export function seedSshWorkspaceSettings(options?: {
  /** `false` = none; omit/`true` = default fixture host; or pass an explicit host list. */
  hosts?: boolean | Array<{ id: string; label: string; host: string; user?: string }>
  enabled?: boolean
}): void {
  const defaultHost = { id: 'dev', label: 'Dev Server', host: 'dev.example', user: 'ubuntu' }
  const hosts =
    options?.hosts === false ? [] : Array.isArray(options?.hosts) ? options.hosts : [defaultHost]
  writeSettings({
    sshWorkspaceEnabled: options?.enabled !== false,
    sshWorkspaceHosts: hosts,
  })
}

export function seedEmptyProject(
  workspaceRoot: string,
  projectId: string,
  options?: {
    subagentsEnabled?: boolean
    mockFollowUps?: boolean
    nextStepSuggestionEnabled?: boolean
    /** Opt into the experimental unattended container runs (off by default). */
    containerRunsEnabled?: boolean
    /** Hand running turns to background workers at quit (on by default in the app). */
    continueTurnsAfterQuit?: boolean
    /** Run every turn in the resident turn host (Settings → Agent; off by default). */
    turnsRunInHost?: boolean
    /** Opt into the experimental "Start planning" composer control (off by default). */
    planModeEnabled?: boolean
    model?: string
    advisorModel?: string
    localServerUrl?: string
    localDefaultModel?: string
    subagentModel?: string
    smallTasksModel?: string
    safetyModel?: string
    reviewModel?: string
    roleModels?: Record<string, string>
    /** Per-model generation parameters, keyed by model selection. */
    modelParameters?: Record<string, { reasoning?: string; temperature?: number; topP?: number }>
    localSubagentsEnabled?: boolean
    webAllowedOrigins?: string[]
    autoPortraitRightPanel?: boolean
    rightPanelPosition?: 'auto' | 'side' | 'bottom'
    theme?: 'system' | 'light' | 'dark'
    uiAccentColor?: string
    uiTintColor?: string
    uiTintStrength?: 'off' | 'subtle' | 'medium' | 'strong'
    /**
     * Opt into the `copse.okf-memories` pack (its `remember`/`recall` tools, the
     * memory prompt block, and the Memories pane). The pack ships off, so a test
     * that needs the Memories pane visible must lift it out of `pluginDisabled`.
     */
    okfMemoriesEnabled?: boolean
    /** Explicit pack directories discovered at Settings load. */
    pluginSources?: readonly string[]
    /**
     * Opt into the `copse.roadmap-plans` pack (its `roadmap_plan` tool + the
     * Roadmap pane). Ships off, like the other experimental packs.
     */
    roadmapPlansEnabled?: boolean
    /** Opt into the experimental CI investigator pack. */
    ciInvestigatorEnabled?: boolean
    developerMode?: boolean
    /** Opt into the read-only Remote Desktop pane. */
    vncEnabled?: boolean
    /**
     * Auto-run for sandbox-contained commands (`autoRunSandboxCommands`, default
     * on). Seed `false` when a spec needs a shell approval dialog to appear
     * regardless of whether the host has a working OS sandbox — with auto-run on,
     * `decideShellPermission` allows anything the sandbox contains and no dialog
     * is shown.
     */
    autoRunSandboxCommands?: boolean
    /** Saved named agent profiles (Settings > Agent > Profiles). */
    agentProfiles?: AgentProfile[]
    registeredAcpAgents?: AcpAgentConfig[]
    windowBounds?: { width: number; height: number }
    /** Bind the seeded project to an SSH host id (requires matching sshWorkspaceHosts). */
    sshHost?: string
    /** Seed rolling usage-ledger events before the app launches. */
    usageEvents?: readonly UsageEvent[]
    /** Seed last-seen OpenRouter rates, including legitimate zero-dollar routes. */
    openRouterPricing?: Record<string, { inputPricePerMTok: number; outputPricePerMTok: number }>
    /**
     * The exact `pluginDisabled` list to write, replacing the host defaults. Use
     * this to opt out of a pack that ships enabled (e.g. drop
     * `copse.post-turn-review`); the per-pack opt-in flags below are ignored
     * when this is set.
     */
    pluginDisabled?: readonly string[]
    /**
     * Opt into the `copse.review` pack (Copse Reviewer: the `review_changes`
     * tool, the "Review changes" bubble and the Changes view's "Review"). Ships
     * off, like the other experimental packs — a test that needs the button or
     * the bubble must lift it out of `pluginDisabled`.
     */
    reviewEnabled?: boolean
    /**
     * Per-project checkout isolation. Left unset, `writeSeedConfig` pins the
     * project to the shared checkout; `default` preserves the product default.
     */
    worktreeMode?: 'always' | 'never' | 'default'
    /** File the seeded project under a sidebar project group (`projectGroups`). */
    projectGroup?: { id: string; name: string }
  },
): void {
  mkdirSync(USER_DATA, { recursive: true })
  const project: Record<string, unknown> = {
    id: projectId,
    path: workspaceRoot,
    name: 'workspace',
  }
  if (options?.projectGroup) project['groupId'] = options.projectGroup.id
  if (options?.worktreeMode && options.worktreeMode !== 'default') {
    project['worktreeMode'] = options.worktreeMode
  }
  if (options?.sshHost) project['sshHost'] = options.sshHost
  const seedConfig: Record<string, unknown> = {
    projects: [project],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [],
  }
  if (options?.projectGroup) seedConfig['projectGroups'] = [options.projectGroup]
  // Plugin enablement lives in `config.json` under `pluginDisabled` (what the
  // plugin service reads via `storageGet`). Write it explicitly: an explicit
  // `pluginDisabled` wins, otherwise the host defaults with the opted-in
  // plugins lifted out.
  const enabledPlugins: string[] = []
  if (options?.reviewEnabled) enabledPlugins.push('copse.review')
  if (options?.roadmapPlansEnabled) enabledPlugins.push('copse.roadmap-plans')
  if (options?.okfMemoriesEnabled) enabledPlugins.push('copse.okf-memories')
  if (options?.ciInvestigatorEnabled) enabledPlugins.push('copse.ci-investigator')
  seedConfig['pluginDisabled'] =
    options?.pluginDisabled !== undefined
      ? [...options.pluginDisabled]
      : pluginDisabledSeed(enabledPlugins)
  if (options?.pluginSources) {
    seedConfig['pluginSources'] = [...options.pluginSources]
  }
  if (options?.usageEvents) {
    // The ledger is a directory of `.jsonl` files, one record per line, not a
    // config.json key; the reader takes every file in it.
    mkdirSync(USAGE_EVENTS_PATH, { recursive: true })
    writeFileSync(
      join(USAGE_EVENTS_PATH, 'seeded.jsonl'),
      options.usageEvents.map((event) => `\n${JSON.stringify(event)}`).join(''),
      'utf8',
    )
  }
  writeSeedConfig(seedConfig, {
    preserveProductWorktreeDefault: options?.worktreeMode === 'default',
  })
  const settings: Record<string, unknown> = {}
  if (options?.webAllowedOrigins !== undefined) {
    settings['webAllowedOrigins'] = options.webAllowedOrigins
  }
  if (options?.subagentsEnabled !== undefined) {
    settings['subagentsEnabled'] = options.subagentsEnabled
  }
  if (options?.mockFollowUps) {
    settings['mockFollowUps'] = true
  }
  if (options?.nextStepSuggestionEnabled !== undefined) {
    settings['nextStepSuggestionEnabled'] = options.nextStepSuggestionEnabled
  }
  if (options?.turnsRunInHost !== undefined) {
    settings['turnsRunInHost'] = options.turnsRunInHost
  }
  if (options?.continueTurnsAfterQuit !== undefined) {
    settings['continueTurnsAfterQuit'] = options.continueTurnsAfterQuit
  }
  if (options?.containerRunsEnabled !== undefined) {
    settings['containerRunsEnabled'] = options.containerRunsEnabled
  }
  if (options?.planModeEnabled !== undefined) {
    settings['planModeEnabled'] = options.planModeEnabled
  }
  if (options?.model) {
    settings['model'] = options.model
  }
  if (options?.advisorModel) {
    settings['advisorModel'] = options.advisorModel
  }
  if (options?.localServerUrl) {
    settings['localServerUrl'] = options.localServerUrl
  }
  if (options?.localDefaultModel) {
    settings['localDefaultModel'] = options.localDefaultModel
  }
  if (options?.subagentModel) {
    settings['subagentModel'] = options.subagentModel
  }
  if (options?.smallTasksModel !== undefined) {
    settings['smallTasksModel'] = options.smallTasksModel
  }
  if (options?.safetyModel !== undefined) {
    settings['safetyModel'] = options.safetyModel
  }
  if (options?.reviewModel !== undefined) {
    settings['reviewModel'] = options.reviewModel
  }
  if (options?.roleModels !== undefined) {
    settings['roleModels'] = options.roleModels
  }
  if (options?.modelParameters !== undefined) {
    settings['modelParameters'] = options.modelParameters
  }
  if (options?.localSubagentsEnabled !== undefined) {
    settings['localSubagentsEnabled'] = options.localSubagentsEnabled
  }
  if (options?.autoPortraitRightPanel !== undefined) {
    settings['autoPortraitRightPanel'] = options.autoPortraitRightPanel
  }
  if (options?.rightPanelPosition !== undefined) {
    settings['rightPanelPosition'] = options.rightPanelPosition
  }
  if (options?.theme !== undefined) settings['theme'] = options.theme
  if (options?.uiAccentColor !== undefined) settings['uiAccentColor'] = options.uiAccentColor
  if (options?.uiTintColor !== undefined) settings['uiTintColor'] = options.uiTintColor
  if (options?.uiTintStrength !== undefined) settings['uiTintStrength'] = options.uiTintStrength
  if (options?.developerMode !== undefined) {
    settings['developerMode'] = options.developerMode
  }
  if (options?.vncEnabled !== undefined) {
    settings['vncEnabled'] = options.vncEnabled
  }
  if (options?.autoRunSandboxCommands !== undefined) {
    settings['autoRunSandboxCommands'] = options.autoRunSandboxCommands
  }
  if (options?.agentProfiles !== undefined) {
    settings['agentProfiles'] = options.agentProfiles
  }
  if (options?.registeredAcpAgents !== undefined) {
    settings['registeredAcpAgents'] = options.registeredAcpAgents
  }
  if (options?.windowBounds !== undefined) {
    settings['windowBounds'] = options.windowBounds
  }
  if (options?.openRouterPricing !== undefined) {
    settings['openRouterPricing'] = options.openRouterPricing
  }
  if (Object.keys(settings).length > 0) {
    writeSettings(settings)
  } else {
    writeSettings({})
  }
}

/**
 * Two canvas threads sharing an artefact title: the active thread can render a
 * live preview while the historical thread proves that preview never leaks
 * across the thread boundary.
 */
export function seedCanvasArtefactThreadFixture(
  workspaceRoot: string,
  projectId: string,
  activeThreadId: string,
  historyThreadId: string,
): void {
  const now = Date.now()
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId,
    pluginDisabled: pluginDisabledSeed([]),
    [`threads:${projectId}`]: [
      {
        id: activeThreadId,
        title: 'Current canvas work',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: historyThreadId,
        title: 'Historical canvas work',
        status: 'idle',
        messages: [
          {
            id: 'historical-canvas-answer',
            role: 'assistant',
            content: 'Here is the earlier dashboard render.',
            toolCalls: [
              {
                id: 'historical-canvas-tool',
                name: 'mcp__copse-canvas__render_html_artefact',
                args: { title: 'Sales Dashboard', html: '<h1>historical</h1>' },
                status: 'done',
                result:
                  '[ui resource: ui://canvas/sales-dashboard (text/html, 0.1 KB) — rendered in the canvas]',
              },
            ],
            createdAt: now - 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 1,
        updatedAt: now - 1,
      },
    ],
  })
  writeSettings({ subagentsEnabled: false, model: 'claude-sonnet-4-6' })
}

/**
 * Seed OKF roadmap notes for a project, mirroring the knowledge store's
 * on-disk layout (`~/.copse/knowledge/<projectId>/roadmap/<id>.md`,
 * `src/main/services/storage/knowledge-store.ts`). No `index.jsonl` is written —
 * the store heals unindexed note files in on first read. Existing fixture data
 * for the project is cleared first, and the returned directory is removed by
 * the spec in `after`.
 */
export function seedRoadmapNotes(
  projectId: string,
  notes: {
    id: string
    title: string
    body: string
    status?: string
    category?: string
    complexity?: string
  }[],
): string {
  const knowledgeDir = join(copseDataRoot(), 'knowledge', projectId)
  const roadmapDir = join(knowledgeDir, 'roadmap')
  removeE2eTree(knowledgeDir)
  mkdirSync(roadmapDir, { recursive: true })
  // Fixed, not `new Date()`: the pane prints "Updated <date>", so a live clock
  // changed the reference shot every day.
  const iso = '2026-01-15T09:00:00.000Z'
  for (const note of notes) {
    const contents = [
      '---',
      'type: Roadmap',
      `id: ${note.id}`,
      `title: "${note.title}"`,
      'tags: []',
      `status: ${note.status ?? 'ready'}`,
      ...(note.category ? [`category: ${note.category}`] : []),
      ...(note.complexity ? [`complexity: ${note.complexity}`] : []),
      `createdAt: ${iso}`,
      `updatedAt: ${iso}`,
      '---',
      '',
      note.body,
      '',
    ].join('\n')
    writeFileSync(join(roadmapDir, `${note.id}.md`), contents, 'utf8')
  }
  return knowledgeDir
}

/**
 * Seed OKF memory notes for a project, including provenance fields that can only
 * be produced by an agent turn. The files use the product's real knowledge-store
 * format; no test-only renderer or IPC state is introduced.
 */
export function seedMemoryNotes(
  projectId: string,
  notes: {
    id: string
    title: string
    body: string
    tags?: string[]
    externalContext?: boolean
  }[],
): string {
  const knowledgeDir = join(copseDataRoot(), 'knowledge', projectId)
  const memoryDir = join(knowledgeDir, 'memory')
  removeE2eTree(knowledgeDir)
  mkdirSync(memoryDir, { recursive: true })
  const iso = '2026-10-01T12:00:00.000Z'
  for (const note of notes) {
    const contents = [
      '---',
      'type: Memory',
      `id: ${note.id}`,
      `title: "${note.title}"`,
      `tags: [${(note.tags ?? []).join(', ')}]`,
      `createdAt: ${iso}`,
      `updatedAt: ${iso}`,
      ...(note.externalContext ? ['externalContext: "true"'] : []),
      '---',
      '',
      note.body,
      '',
    ].join('\n')
    writeFileSync(join(memoryDir, `${note.id}.md`), contents, 'utf8')
  }
  return knowledgeDir
}

/** Where the app keeps project-keyed knowledge (OKF memories) under this run's profile. */
export function e2eKnowledgeDir(): string {
  return join(copseDataRoot(), 'knowledge')
}

/**
 * Two persisted projects with an idle thread in the first and the OKF memory
 * tools enabled — for checking that a turn writes to its own project's stores
 * after the window switches to the other project.
 */
export function seedTwoProjectStoresFixture(input: {
  readonly a: { readonly id: string; readonly path: string; readonly name: string }
  readonly b: { readonly id: string; readonly path: string; readonly name: string }
  readonly threadId: string
}): void {
  const createdAt = Date.UTC(2026, 9, 1, 12)
  writeSeedConfig({
    projects: [input.a, input.b],
    activeProjectId: input.a.id,
    expandedProjectId: input.a.id,
    activeThreadId: input.threadId,
    pluginDisabled: pluginDisabledSeed(['copse.okf-memories']),
    [`threads:${input.a.id}`]: [
      {
        id: input.threadId,
        title: 'Record a project convention',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt,
        updatedAt: createdAt,
      },
    ],
  })
}

/**
 * A completed unfiltered memory recall whose result is a size-capped page: a
 * memory clipped to the character cap and the cursor for the next page. Unit
 * coverage exercises the real cap; this persisted transcript keeps the visual
 * proof small and focused on the copy a user sees in the ordinary tool card.
 */
export function seedMemoryRecallTruncationFixture(workspaceRoot: string): void {
  const projectId = 'e2e-memory-recall-truncation-project'
  const threadId = 'e2e-memory-recall-truncation-thread'
  const createdAt = Date.UTC(2026, 8, 29, 12)
  // A size-capped unfiltered page: its one long memory is clipped to the
  // character cap, and the cursor resumes at the memory the cap left out.
  const body = Array.from(
    { length: 40 },
    (_, i) => `- Step ${String(i + 1)}: run the release checklist item and record the result.`,
  ).join('\n')
  const result = [
    'Found 3 memories (showing 1–1):',
    `## Release checklist [release] — 2026-09-01T09:00:00.000Z\n_id: release-checklist, revision: 1 · sources: unknown_\n\n${body}`,
    '(Memory truncated at 20,000 characters; call recall with a query naming it to read it in full.)',
    'More memories available. Next cursor: m:1',
  ].join('\n\n')

  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    pluginDisabled: pluginDisabledSeed(['copse.okf-memories']),
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Recall project memories',
        status: 'idle',
        messages: [
          {
            id: 'memory-recall-user',
            role: 'user',
            content: 'What project memories do we have?',
            toolCalls: [],
            createdAt,
          },
          {
            id: 'memory-recall-assistant',
            role: 'assistant',
            content:
              'There are more memories than fit in an unfiltered result. Use a query to find a specific one.',
            toolCalls: [
              {
                id: 'memory-recall-truncated',
                name: 'recall',
                args: {},
                status: 'done',
                result,
              },
            ],
            createdAt: createdAt + 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt,
        updatedAt: createdAt + 1,
      },
    ],
  })
  seedE2eViewport({ width: 1280, height: 800 }, { theme: 'dark' })
}

/** Two projects on the same workspace root for project-switch e2e (#502). */
export function seedProjectSwitchFixture(
  workspaceRoot: string,
  options?: {
    activeProjectId?: 'project-a' | 'project-b'
    windowBounds?: { width: number; height: number }
    /** Show the Roadmap pane while exercising a project switch. */
    roadmapPlansEnabled?: boolean
  },
): { projectAId: string; projectBId: string } {
  const projectAId = 'e2e-project-switch-a'
  const projectBId = 'e2e-project-switch-b'
  const activeProjectId = options?.activeProjectId === 'project-b' ? projectBId : projectAId
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [
      { id: projectAId, path: workspaceRoot, name: 'Project A' },
      { id: projectBId, path: workspaceRoot, name: 'Project B' },
    ],
    activeProjectId,
    ...(options?.windowBounds ? { windowBounds: options.windowBounds } : {}),
    [`threads:${projectAId}`]: [],
    [`threads:${projectBId}`]: [],
    pluginDisabled: pluginDisabledSeed(options?.roadmapPlansEnabled ? ['copse.roadmap-plans'] : []),
  })
  writeSettings({})
  return { projectAId, projectBId }
}

/**
 * Three named projects — plus, optionally, a group holding the third — for the
 * sidebar drag-and-drop specs (issue #1685). Three is the smallest count where
 * a reorder is unambiguous: with two, "moved up" and "moved down" produce the
 * same list and a screenshot could not tell a working drag from a broken one.
 */
export function seedProjectGroupsFixture(
  workspaceRoot: string,
  options?: { withGroup?: boolean },
): { projectIds: string[]; groupId: string } {
  const projectIds = ['e2e-drag-alpha', 'e2e-drag-beta', 'e2e-drag-gamma']
  const groupId = 'e2e-drag-group'
  const names = ['Alpha', 'Beta', 'Gamma']
  mkdirSync(USER_DATA, { recursive: true })
  const projects = projectIds.map((id, index) => ({
    id,
    path: workspaceRoot,
    name: names[index] ?? id,
    // Only Gamma starts grouped, so the same fixture offers both a project to
    // drag into the group and a group with something already in it.
    ...(options?.withGroup === true && index === 2 ? { groupId } : {}),
  }))
  writeSeedConfig({
    projects,
    activeProjectId: projectIds[0],
    ...(options?.withGroup === true
      ? { projectGroups: [{ id: groupId, name: 'Client work' }] }
      : {}),
    ...Object.fromEntries(projectIds.map((id) => [`threads:${id}`, []])),
  })
  writeSettings({})
  return { projectIds, groupId }
}

/**
 * Project with a stored OpenRouter API key, a custom model, and a (test-only)
 * `openRouterApiBase` pointing at a local fixture so the picker fetches a known
 * free/tool-capable model list without hitting the real OpenRouter API. The key
 * record matches the base64-plaintext shape `setApiKey` writes when OS secure
 * storage is unavailable, which is all `hasApiKey` needs to report it set.
 */
export function seedOpenRouterFixture(
  workspaceRoot: string,
  options?: {
    apiBase?: string
    freeMode?: boolean
    localServerUrl?: string
    model?: string
    registeredAcpAgents?: AcpAgentConfig[]
    openRouterZdrOnly?: boolean
  },
): void {
  const projectId = 'e2e-openrouter-project'
  const now = Date.parse('2026-07-28T10:00:00.000Z')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: 'e2e-openrouter-qwen',
    [`threads:${projectId}`]: [
      {
        id: 'e2e-openrouter-qwen',
        title: 'Current Qwen thread',
        status: 'idle',
        messages: [
          {
            id: 'e2e-openrouter-qwen-message',
            role: 'user',
            content: 'Use Qwen for this task.',
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        model: 'openrouter:qwen/qwen3-235b-a22b:free',
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'e2e-openrouter-claude',
        title: 'Previous Claude thread',
        status: 'idle',
        messages: [
          {
            id: 'e2e-openrouter-claude-message',
            role: 'user',
            content: 'Use Claude for this task.',
            createdAt: now - 1_000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        model: 'openrouter:anthropic/claude-3.5-sonnet',
        createdAt: now - 1_000,
        updatedAt: now - 1_000,
      },
    ],
  })
  writeSettings({
    model: options?.model ?? 'openrouter:qwen/qwen3-235b-a22b:free',
    openRouterModel: 'anthropic/claude-3.5-sonnet',
    ...(options?.freeMode ? { openRouterFreeMode: true } : {}),
    ...(options?.apiBase ? { openRouterApiBase: options.apiBase } : {}),
    ...(options?.localServerUrl ? { localServerUrl: options.localServerUrl } : {}),
    ...(options?.registeredAcpAgents ? { registeredAcpAgents: options.registeredAcpAgents } : {}),
    ...(options?.openRouterZdrOnly !== undefined
      ? { openRouterZdrOnly: options.openRouterZdrOnly }
      : {}),
    apiKey: {
      openrouter: {
        v: 1,
        enc: Buffer.from('sk-or-e2e-key', 'utf8').toString('base64'),
        plain: true,
      },
    },
  })
}

/**
 * Seed a Cursor key for the remote-agent model picker e2e. Point
 * `remoteAgentBaseUrl` at a local fixture that serves `GET /v1/models` (Cursor
 * validation + catalog share that base). Claude Cloud Agent rows are covered by
 * unit tests — Anthropic key validation hits the real API and can't be stubbed
 * from seed data alone.
 */
export function seedRemoteAgentModelsFixture(
  workspaceRoot: string,
  options: { apiBase: string; model?: string },
): void {
  const projectId = 'e2e-remote-models-project'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [],
  })
  writeSettings({
    model: options.model ?? 'remote-agent:cursor',
    remoteAgentBaseUrl: options.apiBase,
    apiKey: {
      cursor: {
        v: 1,
        enc: Buffer.from('e2e-cursor-key', 'utf8').toString('base64'),
        plain: true,
      },
    },
  })
}

/** Tool args containing HTML-like strings that break innerHTML <pre> templates. */
export const INNERHTML_TRAP_ARGS = {
  path: 'index.html',
  content: '</pre><img src=x alt="injected"><pre>',
} as const

export function seedInnerHtmlToolArgsFixture(workspaceRoot: string): void {
  const projectId = 'e2e-innerhtml-project'
  const threadId = 'e2e-innerhtml-thread'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'innerHTML trap test',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-innerhtml',
            role: 'assistant',
            content: 'Wrote a file with tricky HTML-like content in the arguments.',
            toolCalls: [
              {
                id: 'tc-write-trap',
                name: 'write_file',
                args: INNERHTML_TRAP_ARGS,
                status: 'done',
                result: 'Wrote index.html',
                editStats: { additions: 1, deletions: 0 },
              },
            ],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** Assistant message with sprint retrospective metadata using &nbsp; pipe separators. */
export function seedSprintRetroNbspFixture(workspaceRoot: string): void {
  const projectId = 'e2e-sprint-retro-project'
  const threadId = 'e2e-sprint-retro-thread'
  const sprintMetadataLine =
    '**Sprint Dates:** 2025-01-13 → 2025-01-27 &nbsp;&nbsp;|&nbsp;&nbsp; **Team:** Platform Squad &nbsp;&nbsp;|&nbsp;&nbsp; **Velocity:** 42/55 points'
  const content = [
    "Here's another markdown example — this time a **Sprint Retrospective** with different formatting patterns:",
    '',
    '---',
    '',
    '# 📊 Sprint 24 Retrospective',
    '',
    sprintMetadataLine,
    '',
    '---',
    '',
    '## Sprint Summary',
    '',
    '| Metric | Planned | Completed | % Done |',
    '|--------|---------|-----------|:------:|',
    '| Story Points | 55 | 42 | 76% |',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Sprint retrospective nbsp',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-sprint-retro',
            role: 'assistant',
            content,
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** Job description with two consecutive nbsp metadata lines (must not become a table). */
export function seedJobDescriptionMetadataFixture(workspaceRoot: string): void {
  const projectId = 'e2e-jd-metadata-project'
  const threadId = 'e2e-jd-metadata-thread'
  const content = readFileSync(
    join(workspaceRoot, 'tests/fixtures/job-description-metadata.md'),
    'utf8',
  )
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Job description metadata',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-jd-metadata',
            role: 'assistant',
            content,
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** Assistant message with a root-relative markdown link to a real workspace file. */
export function seedMarkdownWorkspaceLinkFixture(workspaceRoot: string): void {
  const projectId = 'e2e-markdown-workspace-link-project'
  const threadId = 'e2e-markdown-workspace-link-thread'
  const content =
    'See [Type safety guide](/docs/type-safety.md) for renderer and main-process conventions.'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Workspace markdown link',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-workspace-link',
            role: 'assistant',
            content,
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/**
 * Two threads; the active one's reply names a workspace file in inline code so
 * it resolves into a file-reference link. Renaming either thread fires
 * `threads_changed` without touching the transcript.
 */
export const TRANSCRIPT_REBUILD_FILE = 'src/renderer/views/command-palette.ts'

export function seedTranscriptRebuildFixture(workspaceRoot: string): {
  activeTitle: string
  otherTitle: string
} {
  const projectId = 'e2e-transcript-rebuild-project'
  const activeTitle = 'Palette ordering'
  const otherTitle = 'Background thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: 'e2e-transcript-rebuild-active',
    [`threads:${projectId}`]: [
      {
        id: 'e2e-transcript-rebuild-active',
        title: activeTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-rebuild-user',
            role: 'user',
            content: 'Should projects come first in the palette?',
            createdAt: now - 2000,
          },
          {
            id: 'msg-rebuild-assistant',
            role: 'assistant',
            content: `The palette builds entries in \`${TRANSCRIPT_REBUILD_FILE}\` and renders them in the order they are added.`,
            createdAt: now - 1000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 2000,
        updatedAt: now,
      },
      {
        id: 'e2e-transcript-rebuild-other',
        title: otherTitle,
        status: 'idle',
        messages: [
          { id: 'msg-rebuild-other', role: 'user', content: 'Unrelated.', createdAt: now - 5000 },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 5000,
        updatedAt: now - 5000,
      },
    ],
  })
  return { activeTitle, otherTitle }
}

/** The prompt the keyed-reconcile spec sends into {@link seedTranscriptReconcileFixture}'s thread. */
export const TRANSCRIPT_RECONCILE_PROMPT = 'Which tests cover the palette order?'

/**
 * One finished turn whose reply carries a file path (resolved into a link after
 * render) and a finished tool card (a disclosure the reader can open). The
 * keyed-reconcile spec then sends a new prompt and checks that both survive.
 */
export function seedTranscriptReconcileFixture(workspaceRoot: string): void {
  const projectId = 'e2e-transcript-reconcile-project'
  const threadId = 'e2e-transcript-reconcile-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Palette ordering',
        status: 'idle',
        messages: [
          {
            id: 'msg-reconcile-user',
            role: 'user',
            content: 'Where does the palette decide its order?',
            createdAt: now - 2000,
          },
          {
            id: 'msg-reconcile-assistant',
            role: 'assistant',
            content: `The palette builds entries in \`${TRANSCRIPT_REBUILD_FILE}\` and renders them in the order they are added.`,
            toolCalls: [
              {
                id: 'tc-reconcile-read',
                name: 'read_file',
                args: { path: TRANSCRIPT_REBUILD_FILE },
                status: 'done',
                result: 'export {}\n',
              },
            ],
            createdAt: now - 1000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 2000,
        updatedAt: now,
      },
    ],
  })
  writeSettings({ subagentsEnabled: false })
}

/**
 * The keyed-reconcile thread plus two cards that draw thread-wide state: a
 * standing `propose_thread` offer (its answer lives on the thread) and the
 * thread's trailing Copse Reviewer report with one finding the reader can
 * open. Answering the offer used to rebuild every row, and every chrome sync
 * recreated the report card.
 */
export function seedThreadWideReconcileFixture(workspaceRoot: string): void {
  const projectId = 'e2e-thread-wide-reconcile-project'
  const threadId = 'e2e-thread-wide-reconcile-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Palette ordering',
        status: 'idle',
        messages: [
          {
            id: 'msg-reconcile-user',
            role: 'user',
            content: 'Where does the palette decide its order?',
            createdAt: now - 3000,
          },
          {
            id: 'msg-reconcile-assistant',
            role: 'assistant',
            content: `The palette builds entries in \`${TRANSCRIPT_REBUILD_FILE}\` and renders them in the order they are added.`,
            toolCalls: [
              {
                id: 'tc-reconcile-read',
                name: 'read_file',
                args: { path: TRANSCRIPT_REBUILD_FILE },
                status: 'done',
                result: 'export {}\n',
              },
            ],
            createdAt: now - 2000,
          },
          {
            id: 'msg-reconcile-proposal',
            role: 'assistant',
            content: 'The ranking deserves its own thread.',
            toolCalls: [
              {
                id: 'tc-reconcile-propose',
                name: 'propose_thread',
                args: {
                  title: 'Split palette ranking out',
                  summary: 'Move the palette ranking into its own module with its own tests.',
                  rationale: 'It is a refactor, so it should not ride along with this answer.',
                  prompt: 'Move the ranking out of command-palette.ts into its own module.',
                },
                status: 'done',
                result: 'Offered to the user.',
              },
            ],
            createdAt: now - 1000,
          },
        ],
        reviewReport: {
          status: 'done',
          startedAt: now,
          models: { reviewer: 'gpt-5', challenger: 'claude-opus-4-8' },
          lenses: ['correctness'],
          baseRef: 'HEAD',
          headCommit: 'abc1234def',
          dirtyWorkingTree: true,
          execution: {
            backend: 'os-sandbox',
            strength: 'os-sandbox',
            executed: true,
            reason: 'own diff behind the OS sandbox',
          },
          checks: [{ kind: 'typecheck', verdict: 'clean' }],
          notChecked: [],
          findings: [
            {
              id: 'aaaabbbbccccdddd',
              path: TRANSCRIPT_REBUILD_FILE,
              startLine: 12,
              endLine: 12,
              claim: 'Entries added in the same tick keep insertion order only by accident.',
              class: 'contract',
              severity: 'medium',
              confidence: 'medium',
              verdict: { status: 'unverified', reason: 'Survived challenge: no sort is stable.' },
              raisedBy: ['gpt-5 (correctness)'],
              corroboratedBy: [],
              challengedBy: ['claude-opus-4-8'],
              evidence: [],
            },
          ],
          appendix: 0,
          refuted: 0,
          reviewers: [],
          verification: null,
          durationMs: 4_000,
        },
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 3000,
        updatedAt: now,
      },
    ],
  })
  writeSettings({ subagentsEnabled: false })
}

export const THREAD_RETURN_THREAD = 'e2e-thread-return-thread'
export const THREAD_RETURN_OTHER_THREAD = 'e2e-thread-return-other-thread'

/**
 * The keyed-reconcile thread beside a second, short thread, so the reader can
 * switch away and come back. A return used to build every row again.
 */
export function seedThreadReturnFixture(workspaceRoot: string): void {
  const projectId = 'e2e-thread-return-project'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: THREAD_RETURN_THREAD,
    [`threads:${projectId}`]: [
      {
        id: THREAD_RETURN_THREAD,
        title: 'Palette ordering',
        status: 'idle',
        messages: [
          {
            id: 'msg-reconcile-user',
            role: 'user',
            content: 'Where does the palette decide its order?',
            createdAt: now - 2000,
          },
          {
            id: 'msg-reconcile-assistant',
            role: 'assistant',
            content: `The palette builds entries in \`${TRANSCRIPT_REBUILD_FILE}\` and renders them in the order they are added.`,
            toolCalls: [
              {
                id: 'tc-reconcile-read',
                name: 'read_file',
                args: { path: TRANSCRIPT_REBUILD_FILE },
                status: 'done',
                result: 'export {}\n',
              },
            ],
            createdAt: now - 1000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 2000,
        updatedAt: now,
      },
      {
        id: THREAD_RETURN_OTHER_THREAD,
        title: 'Release notes',
        status: 'idle',
        messages: [
          {
            id: 'msg-return-other-user',
            role: 'user',
            content: 'Draft the release notes.',
            createdAt: now - 4000,
          },
          {
            id: 'msg-return-other-assistant',
            role: 'assistant',
            content: 'Drafted them under the Unreleased heading.',
            createdAt: now - 3000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 4000,
        updatedAt: now - 3000,
      },
    ],
  })
  writeSettings({ subagentsEnabled: false })
}

/** Thematic breaks (spaced marker runs) + multi-backtick / multi-line code spans. */
export function seedMarkdownConformanceFixture(workspaceRoot: string): void {
  const projectId = 'e2e-markdown-conformance-project'
  const threadId = 'e2e-markdown-conformance-thread'
  const content = [
    'Thematic breaks from spaced markers:',
    '',
    '* * *',
    '',
    'Some prose between breaks.',
    '',
    '- - -',
    '',
    'Inline code spans: a multi-backtick span `` foo ` bar `` keeps the interior backtick,',
    'and ``code`` renders too.',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Markdown conformance',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-conformance',
            role: 'assistant',
            content,
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

export function seedBrowserLinkChatFixture(workspaceRoot: string, url: string): void {
  writeSettings({ webAllowedOrigins: [new URL(url).origin] })
  const projectId = 'e2e-browser-link-chat-project'
  const threadId = 'e2e-browser-link-chat-thread'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Browser link chat',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-link',
            role: 'assistant',
            content: `See [Local browser page](${url}) for details.`,
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/**
 * Two threads where one owns a Cursor cloud run. Used to prove browser/chat
 * navigation to `cursor.com/agents/...` loads the page and does **not** steal
 * the active thread (thread handoff stays on the PR pane button).
 */
export function seedBrowserCursorAgentThreadFixture(workspaceRoot: string): void {
  writeSettings({
    windowBounds: { width: 1280, height: 800 },
    layout: { projectsPaneWidth: 260, filesPaneWidth: 480, fileTreeWidth: 200 },
    webAllowedOrigins: [
      'https://cursor.com',
      'https://*.cursor.com',
      'https://api.workos.com',
      'https://authenticate.cursor.sh',
      'https://authenticator.cursor.sh',
    ],
  })
  const projectId = 'e2e-browser-cursor-agent-project'
  const linkedThreadId = 'e2e-browser-cursor-agent-linked-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: 'e2e-browser-cursor-agent-github-thread',
        title: 'Review agent PR on GitHub',
        status: 'idle',
        messages: [
          {
            id: 'msg-github-review',
            role: 'assistant',
            content: 'Reviewing the pull request in the built-in browser.',
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: linkedThreadId,
        title: 'Linked Cursor agent thread',
        status: 'idle',
        messages: [
          {
            id: 'msg-linked-cursor-run',
            role: 'assistant',
            content: 'This thread launched the matching Cursor cloud agent.',
            createdAt: now - 1_000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'bc-e2e-linked-agent',
          createdAt: now - 1_000,
        },
        createdAt: now - 1_000,
        updatedAt: now - 1_000,
      },
    ],
  })
}

/** Remote-artifact summary whose valid filename contains Markdown syntax. */
export function seedRemoteArtifactFilenameFixture(workspaceRoot: string, summary: string): void {
  const projectId = 'e2e-remote-artifact-filename-project'
  const threadId = 'e2e-remote-artifact-filename-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Remote artifact filename',
        status: 'idle',
        messages: [
          {
            id: 'msg-remote-artifact-filename',
            role: 'assistant',
            content: `Remote work completed.${summary}`,
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'bc-e2e-artifact-filename',
          createdAt: now,
        },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
}

/** Thread with a GitHub PR markdown link for PR panel e2e. */
export function seedPrPanelChatFixture(
  workspaceRoot: string,
  options?: { worktreeMode?: 'always' | 'never'; roadmapPlansEnabled?: boolean },
): void {
  const projectId = 'e2e-pr-panel-project'
  const threadId = 'e2e-pr-panel-thread'
  const mockPrUrl = 'https://github.com/copse-dev/copse-panel/pull/42'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [
      {
        id: projectId,
        path: workspaceRoot,
        name: 'workspace',
        ...(options?.worktreeMode ? { worktreeMode: options.worktreeMode } : {}),
      },
    ],
    activeProjectId: projectId,
    pluginDisabled: pluginDisabledSeed(options?.roadmapPlansEnabled ? ['copse.roadmap-plans'] : []),
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'PR panel chat',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-pr-link',
            role: 'assistant',
            content: `Track progress in [PR #42](${mockPrUrl}).`,
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/**
 * Like {@link seedPrPanelChatFixture}, but the thread also carries a
 * `remoteAgentLink` (issue #690) pointing at the same PR, so the PR pane badges
 * the row as agent-owned and offers an "open thread" jump. The reverse index is
 * rebuilt from this meta on first read (no index file is seeded).
 */
export function seedPrPanelAgentLinkFixture(workspaceRoot: string): void {
  const projectId = 'e2e-pr-agent-link-project'
  const threadId = 'e2e-pr-agent-link-thread'
  const mockPrUrl = 'https://github.com/copse-dev/copse-panel/pull/42'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    // Active thread carries the chat PR link (so the linked section appears)
    // but not the agent ownership — that lives on the quieter thread so the
    // PR "open agent thread" jump has somewhere visible to switch to.
    [`threads:${projectId}`]: [
      {
        id: 'e2e-pr-agent-link-other-thread',
        title: 'Unrelated local work',
        status: 'idle',
        messages: [
          {
            id: 'msg-unrelated-pr-link',
            role: 'assistant',
            content: `Track progress in [PR #42](${mockPrUrl}).`,
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: threadId,
        title: 'Agent PR chat',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-pr-link',
            role: 'assistant',
            content: `Opened [PR #42](${mockPrUrl}) for you.`,
            createdAt: now - 1_000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'e2e-agent-1',
          prUrl: mockPrUrl,
          repo: 'copse-dev/copse-panel',
          createdAt: now - 1_000,
        },
        createdAt: now - 1_000,
        updatedAt: now - 1_000,
      },
    ],
  })
}

/** Git tool cards followed by an ordered-list summary (typical post-tool agent reply). */
export function seedGitSummaryMarkdownFixture(workspaceRoot: string): void {
  const projectId = 'e2e-git-summary-md-project'
  const threadId = 'e2e-git-summary-md-thread'
  const summary = [
    "Here's a summary of the three changed files:",
    '',
    '1. `src/main/project-sandbox/sandbox-fs-client.ts`',
    '',
    'Introduces a **sandboxed filesystem client** that routes reads and writes through a worker thread when the project sandbox is active.',
    '',
    '2. `src/main/project-sandbox/sandbox-fs-worker.ts`',
    '',
    'Worker thread that handles file operations under seatbelt constraints and reports results back to the main process.',
    '',
    '3. `src/main/project-sandbox/spawn.ts`',
    '',
    'Adds sandbox spawn helpers and wires ASRT seatbelt initialization for macOS project commands.',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Git summary markdown',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-git-summary',
            role: 'user',
            content: 'Can you summarise the git changes?',
            toolCalls: [],
            createdAt: Date.now(),
          },
          {
            id: 'msg-assistant-git-tools',
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-git-status',
                name: 'git_status',
                args: {},
                status: 'done',
                result: 'M sandbox-fs-client.ts\nM sandbox-fs-worker.ts\nM spawn.ts',
              },
              {
                id: 'tc-git-diff',
                name: 'git_diff',
                args: {},
                status: 'done',
                result: 'diff --git a/src/main/project-sandbox/spawn.ts',
              },
            ],
            createdAt: Date.now(),
          },
          {
            id: 'msg-assistant-git-summary',
            role: 'assistant',
            content: summary,
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** User prompt with newlines and inline markdown for transcript rendering eval. */
export function seedUserPromptMarkdownFixture(workspaceRoot: string): void {
  const projectId = 'e2e-user-prompt-markdown-project'
  const threadId = 'e2e-user-prompt-markdown-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'User prompt markdown',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-markdown',
            role: 'user',
            content:
              'line one\nline two\n\n**bold item**\n\nI typed <placeholder command> and kept it.',
            toolCalls: [],
            createdAt: now,
          },
        ],
        todos: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
}

/**
 * A markdown anchor for creating a side chat through the real message action.
 */
export function seedSideChatMarkdownFixture(workspaceRoot: string): void {
  const projectId = 'e2e-side-chat-markdown-project'
  const parentId = 'e2e-side-chat-markdown-parent'
  const anchorId = 'msg-side-chat-anchor'
  const now = 1767225600000
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: parentId,
    [`threads:${projectId}`]: [
      {
        id: parentId,
        title: 'Side chat markdown parent',
        status: 'idle',
        messages: [
          {
            id: anchorId,
            role: 'assistant',
            content:
              '[PR #3595](https://github.com/copse-dev/agent-pane/pull/3595) uses foo_bar_baz at commit `abc`',
            toolCalls: [],
            createdAt: now,
          },
        ],
        todos: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
}

/** Long sticky user prompt (>10 lines) for mid-fold accordion visual eval. */
export function seedUserPromptFoldFixture(workspaceRoot: string): void {
  const projectId = 'e2e-user-prompt-fold-project'
  const threadId = 'e2e-user-prompt-fold-thread'
  const now = Date.now()
  const longPrompt = [
    'Session notes: this session persists across turns, and background agents keep running.',
    'The session is reaped after idle timeout; keep background work bounded.',
    '',
    'Environment note: sandbox writes only in the workspace and TMPDIR.',
    'Prefer targeted searches over broad directory dumps.',
    'Use copse MCP tools for shell, git, and GitHub when available.',
    'Archive under review includes meta.json, events.jsonl, and messages.',
    'Distinguish observed findings from inferences; cite evidence first.',
    'Do not invent paths that were not in the archive listing.',
    'Keep the sticky prompt short enough that the answer stays readable.',
    '',
    'What I saw: Lots of prompts — can you explore why?',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'User prompt fold',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-fold',
            role: 'user',
            content: longPrompt,
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-fold',
            role: 'assistant',
            content:
              'The sticky prompt should stay compact while folded so this reply remains visible underneath.',
            toolCalls: [],
            createdAt: now + 1,
          },
        ],
        todos: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
}

/**
 * Enough short back-and-forth to make the transcript taller than the app
 * window before the spec submits anything live through the composer — the
 * repro shape for #2457 (scroll the composer to the prompt on submit).
 */
export function seedLongPromptScrollFixture(workspaceRoot: string): void {
  const projectId = 'e2e-long-prompt-scroll-project'
  const threadId = 'e2e-long-prompt-scroll-thread'
  const now = Date.now()
  const history = [
    {
      user: 'Which changes are candidates for Friday’s release?',
      assistant:
        'The desktop sync fix, the account-recovery copy update, and the queue monitoring dashboard are ready for release review; the search experiment remains behind its feature flag.',
    },
    {
      user: 'Has the migration been rehearsed on staging?',
      assistant:
        'Yes. The migration completed against the staging snapshot, and the team recorded a backup identifier plus the query that verifies the new index after deployment.',
    },
    {
      user: 'Who still needs to sign off on the user-facing changes?',
      assistant:
        'Design needs to verify the recovery screen at narrow widths, accessibility is checking the new error announcement, and Support is reviewing the revised escalation wording.',
    },
    {
      user: 'What should on-call monitor after the rollout begins?',
      assistant:
        'Keep the error-rate, login completion, queue latency, and payment reconciliation dashboards open, with the incident lead paged if error rate or queue lag crosses the agreed threshold.',
    },
    {
      user: 'Are older clients safe while the new service version is rolling out?',
      assistant:
        'The API remains backward compatible for one release cycle, and the server accepts both payload shapes until the mobile adoption metric clears the retirement threshold.',
    },
    {
      user: 'What is the rollback path if the queue begins to fall behind?',
      assistant:
        'Pause the feature flag first, return the service to the prior version, preserve the queue samples for diagnosis, and reverse the migration only if the compatibility check fails.',
    },
    {
      user: 'Do we need any customer communication before the release window?',
      assistant:
        'Publish the maintenance note, prepare the status-page update, and give Support the incident reference and expected recovery language before the release captain starts the deployment.',
    },
    {
      user: 'What should we cover in the post-release review?',
      assistant:
        'Compare the observed metrics with the launch thresholds, record any manual steps that surprised on-call, and assign follow-up owners for gaps in the checklist or dashboards.',
    },
  ]
  const messages: Record<string, unknown>[] = []
  for (const [i, entry] of history.entries()) {
    messages.push({
      id: `msg-scroll-user-${String(i)}`,
      role: 'user',
      content: entry.user,
      toolCalls: [],
      createdAt: now + i * 2,
    })
    messages.push({
      id: `msg-scroll-assistant-${String(i)}`,
      role: 'assistant',
      content: entry.assistant,
      toolCalls: [],
      createdAt: now + i * 2 + 1,
    })
  }
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Long prompt scroll on submit',
        status: 'idle',
        messages,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
}

/** A representative completed coding turn for conversation hierarchy visual evaluation. */
export function seedConversationVisualHierarchyFixture(workspaceRoot: string): void {
  const projectId = 'e2e-conversation-hierarchy-project'
  const threadId = 'e2e-conversation-hierarchy-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Conversation visual hierarchy',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-hierarchy',
            role: 'user',
            content: 'Can you make sure Prettier passes and commit the formatting fix?',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-check',
            role: 'assistant',
            content: '',
            reasoning:
              'Running the formatter check first, then I will update only the affected file.',
            toolCalls: [
              {
                id: 'tc-format-check',
                name: 'run_shell',
                args: { command: 'npm run format:check' },
                status: 'done',
                result: 'Formatting issues found in tests/e2e/model-picker.e2e.ts',
              },
            ],
            createdAt: now + 1,
          },
          {
            id: 'msg-assistant-result',
            role: 'assistant',
            content: [
              'Prettier is fixed and the formatting change is committed.',
              '',
              '- Formatted `tests/e2e/model-picker.e2e.ts`',
              '- Verified `npm run format:check` passes',
              '- Created commit `abc1234`',
              '- [Open the pull request](https://github.com/copse-dev/agent-pane/pull/899)',
            ].join('\n'),
            toolCalls: [],
            review: {
              status: 'done',
              summary: 'The formatting-only change is scoped correctly. No issues found.',
            },
            createdAt: now + 3,
          },
        ],
        todos: [
          {
            id: 'todo-hierarchy-1',
            content: 'Inspect the affected conversation surfaces',
            status: 'completed',
          },
          {
            id: 'todo-hierarchy-2',
            content: 'Align transcript cards to the reading column',
            status: 'completed',
          },
          {
            id: 'todo-hierarchy-3',
            content: 'Verify the focused screenshot evaluation',
            status: 'completed',
          },
        ],
        comparison: {
          status: 'error',
          models: { a: 'reviewer-a', b: 'reviewer-b', judge: 'judge' },
          reviewA: '',
          reviewB: '',
          synthesis: '',
          error: 'Comparison declined.',
        },
        usage: { inputTokens: 3200, outputTokens: 900 },
        contextSnapshot: {
          contextWindow: 200_000,
          conversationBudget: 180_000,
          conversationTokens: 54_000,
          fillRatio: 0.3,
          updatedAt: now + 3,
        },
        createdAt: now,
        updatedAt: now + 3,
      },
    ],
  })
}

/** A single assistant message with a distinct sentence for the transcript's
 * right-click "Quote in reply" / "Add to roadmap" / "Search" e2e coverage. */
export function seedTranscriptQuoteFixture(workspaceRoot: string): void {
  const projectId = 'e2e-transcript-quote-project'
  const threadId = 'e2e-transcript-quote-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Transcript quote',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-quote',
            role: 'user',
            content: 'What should we do about the flaky upload test?',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-quote',
            role: 'assistant',
            content: 'The migration touches three modules and should ship behind a feature flag.',
            toolCalls: [],
            createdAt: now + 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
}

/**
 * Every surface that used to carry an accent rail, on one screen: the five
 * GitHub alert kinds and a plain quote (flat plate), a thinking disclosure
 * (raised plate), a review and a failed comparison (hatched plate), and a two-thread sidebar so
 * one row is selected and one is not.
 */
export function seedCalloutSurfacesFixture(workspaceRoot: string): void {
  const projectId = 'e2e-callout-surfaces-project'
  const threadId = 'e2e-callout-surfaces-thread'
  const otherThreadId = 'e2e-callout-surfaces-other-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Callout surfaces',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-callouts',
            role: 'user',
            content: 'Summarise what I need to know before I upgrade.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-callouts',
            role: 'assistant',
            content: [
              'Here is what the upgrade changes.',
              '',
              '> [!NOTE]',
              '> Useful information that users should know, even when skimming.',
              '',
              '> [!TIP]',
              '> Helpful advice for doing things better or more easily.',
              '',
              '> [!IMPORTANT]',
              '> Key information users need to know to achieve their goal.',
              '',
              '> [!WARNING]',
              '> Urgent info that needs immediate attention to avoid problems.',
              '',
              '> [!CAUTION]',
              '> Advises about risks or negative outcomes of certain actions.',
              '',
              '> A plain quote carries no label — the quote itself is the whole marker.',
            ].join('\n'),
            reasoning: 'Checking the release notes for anything that changes the migration order.',
            toolCalls: [],
            review: {
              status: 'done',
              summary: 'The upgrade notes match the changelog. No issues found.',
            },
            createdAt: now + 1,
          },
        ],
        comparison: {
          status: 'error',
          models: { a: 'reviewer-a', b: 'reviewer-b', judge: 'judge' },
          reviewA: '',
          reviewB: '',
          synthesis: '',
          error: 'Comparison declined.',
        },
        createdAt: now,
        updatedAt: now + 1,
      },
      {
        id: otherThreadId,
        title: 'An unselected thread',
        status: 'idle',
        messages: [],
        createdAt: now - 1000,
        updatedAt: now - 1000,
      },
    ],
  })
}

/**
 * Assistant answer trailed by a Cursor ACP transport RetriableError.
 * Seeds developer mode so the collapsed transport-note disclosure is visible.
 */
export function seedAcpTransportNoiseFixture(workspaceRoot: string): void {
  const projectId = 'e2e-acp-transport-noise-project'
  const threadId = 'e2e-acp-transport-noise-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'ACP transport noise',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-acp-noise',
            role: 'user',
            content: 'make a pr',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-acp-noise',
            role: 'assistant',
            content: [
              'https://github.com/copse-dev/agent-pane/pull/1818',
              '',
              'Error: RetriableError: WritableIterable is closed',
            ].join('\n'),
            toolCalls: [],
            createdAt: now + 1,
          },
        ],
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
  writeSettings({ developerMode: true })
}

/** Two user turns followed by enough output to exercise the latest-prompt sticky anchor. */
export function seedStickyUserPromptFixture(workspaceRoot: string): void {
  const projectId = 'e2e-sticky-user-prompt-project'
  const threadId = 'e2e-sticky-user-prompt-thread'
  const now = Date.now()
  const previewImages = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#375b68"/><rect x="32" y="32" width="576" height="48" rx="8" fill="#a9c5c6"/><rect x="32" y="104" width="260" height="264" rx="8" fill="#789da1"/><rect x="316" y="104" width="292" height="264" rx="8" fill="#1d3540"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="640"><rect width="400" height="640" fill="#584766"/><rect x="28" y="28" width="344" height="72" rx="8" fill="#af8db8"/><rect x="28" y="124" width="344" height="488" rx="8" fill="#392c48"/></svg>',
  ].map((svg) => `data:image/svg+xml,${encodeURIComponent(svg)}`)
  const firstResult = [
    'The initial pass is complete.',
    '',
    ...Array.from(
      { length: 8 },
      (_, index) =>
        `Initial result ${String(index + 1)}: inspected the relevant renderer and interaction code.`,
    ),
  ].join('\n\n')
  const latestResult = [
    'Applying the follow-up request now.',
    '',
    ...Array.from(
      { length: 32 },
      (_, index) =>
        `- Validation detail ${String(index + 1)} remains visible beneath the active request.`,
    ),
  ].join('\n')
  const machineResult = [
    'The background continuation finished on its own.',
    '',
    ...Array.from(
      { length: 8 },
      (_, index) => `- Continuation detail ${String(index + 1)} scrolled past while it ran.`,
    ),
  ].join('\n')

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Sticky user prompt',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-sticky-first',
            role: 'user',
            content: 'Please inspect the current chat layout.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-sticky-first',
            role: 'assistant',
            content: firstResult,
            toolCalls: [],
            createdAt: now + 1,
          },
          {
            id: 'msg-user-sticky-latest',
            role: 'user',
            content: 'Follow-up: keep this latest request visible while the response grows.',
            images: previewImages,
            toolCalls: [],
            createdAt: now + 2,
          },
          {
            id: 'msg-assistant-sticky-result',
            role: 'assistant',
            content: latestResult,
            toolCalls: [],
            createdAt: now + 3,
          },
          {
            id: 'msg-user-sticky-machine',
            role: 'user',
            content: 'Summarize the background continuation results.',
            toolCalls: [],
            origin: { kind: 'machine', operationId: 'background-checks-17' },
            createdAt: now + 4,
          },
          {
            id: 'msg-assistant-sticky-machine',
            role: 'assistant',
            content: machineResult,
            toolCalls: [],
            createdAt: now + 5,
          },
        ],
        usage: { inputTokens: 2400, outputTokens: 1600 },
        contextSnapshot: {
          contextWindow: 200_000,
          conversationBudget: 180_000,
          conversationTokens: 36_000,
          fillRatio: 0.2,
          updatedAt: now + 5,
        },
        createdAt: now,
        updatedAt: now + 5,
      },
    ],
  })
}

/**
 * G1 hook-card visual eval (decision 10). Seeds an idle thread whose spine
 * carries always-on `hook_run` records (decision 6) so the store folds them into
 * the display-only hook-card family (executions, deny/ask decisions, halts),
 * plus a hook-originated user turn (`origin` persisted on the message) so the
 * origin marker renders. Written by interleaving the exploded message spine with
 * `hook_run` lines anchored to the message they fired within — exactly the
 * on-disk shape `appendHookRun` produces — so the real fold path is exercised.
 */
export function seedHookCardsFixture(
  workspaceRoot: string,
  options?: { developerMode?: boolean },
): void {
  const projectId = 'e2e-hook-cards-project'
  const threadId = 'e2e-hook-cards-thread'
  const now = Date.now()
  const messages: Message[] = [
    {
      id: 'msg-user-hook-open',
      role: 'user',
      content: 'Run the test suite and fix any failures.',
      toolCalls: [],
      createdAt: now,
    },
    {
      id: 'msg-assistant-hook',
      role: 'assistant',
      content: 'Running the suite. A pre-commit hook gated the shell command.',
      toolCalls: [
        {
          id: 'tc-run-tests',
          name: 'run_shell',
          args: { command: 'npm test' },
          status: 'done',
          result: 'All tests passed.',
        },
      ],
      createdAt: now + 1,
    },
    {
      id: 'msg-user-hook-followup',
      role: 'user',
      content: 'You still have open todos — finish them before stopping.',
      toolCalls: [],
      origin: { kind: 'hook', hookId: 'todo-closeout', event: 'stop' },
      createdAt: now + 2,
    },
    {
      id: 'msg-assistant-hook-2',
      role: 'assistant',
      content: 'A stop hook halted the run.',
      toolCalls: [],
      createdAt: now + 3,
    },
  ]

  const hookRun = (overrides: Partial<SpineHookRunLine> & { id: string }): SpineHookRunLine => ({
    v: SPINE_SCHEMA_VERSION,
    type: 'hook_run',
    event: 'beforeShellExecution',
    hookId: 'guard.sh',
    executor: 'command',
    startedAt: now,
    durationMs: 24,
    exitCode: 0,
    parseOk: true,
    decision: {},
    ...overrides,
  })

  // Captured bodies behind the cards (decision 6), so the inspector has real
  // blobs to read back through `hooks:run-detail` rather than a stub.
  const capture = (ref: string, contents: string): { ref: string; contents: string } => ({
    ref,
    contents,
  })
  const denyStdin = JSON.stringify({
    hook_event_name: 'beforeShellExecution',
    command: 'kubectl delete deploy api --context prod',
  })
  const denyStdout = JSON.stringify({ permission: 'deny', agent_message: 'Not against prod.' })
  const closeoutOutcome = JSON.stringify(
    { injectContext: 'You still have open todos — finish them before stopping.' },
    null,
    2,
  )
  const blobs = [
    capture('blobs/hr-deny.payload.json', denyStdin),
    capture('blobs/hr-deny.stdout.txt', denyStdout),
    capture('blobs/hr-deny.stderr.txt', ''),
    capture('blobs/hr-context.outcome.json', closeoutOutcome),
  ]

  // hook_run lines anchor to the message that precedes them in the spine.
  const runsByAnchor: Record<string, SpineHookRunLine[]> = {
    'msg-assistant-hook': [
      hookRun({ id: 'hr-allow', decision: { permission: 'allow' } }),
      hookRun({
        id: 'hr-finalize',
        event: 'stepBoundary',
        hookId: 'finalize-nudge',
        decision: {
          nudgeApplied: true,
          nudgeMechanism: 'tool-enabled-turn',
          injectContextChars: 72,
        },
      }),
      hookRun({
        id: 'hr-deny',
        hookId: 'block-prod.sh',
        decision: { permission: 'deny' },
        payload: { ref: 'blobs/hr-deny.payload.json', sha256: sha256(denyStdin) },
        stdout: { ref: 'blobs/hr-deny.stdout.txt', sha256: sha256(denyStdout) },
        stderr: { ref: 'blobs/hr-deny.stderr.txt', sha256: sha256('') },
      }),
      // A function hook: no process, so no exit code — its whole story is the
      // context it injected, which only the inspector can show.
      {
        v: SPINE_SCHEMA_VERSION,
        type: 'hook_run',
        id: 'hr-context',
        event: 'beforeFinalize',
        hookId: 'todo-finalize-closeout',
        executor: 'function',
        startedAt: now,
        durationMs: 2,
        parseOk: true,
        decision: { injectContextChars: 57 },
        outcome: { ref: 'blobs/hr-context.outcome.json', sha256: sha256(closeoutOutcome) },
      },
    ],
    'msg-assistant-hook-2': [
      hookRun({
        id: 'hr-halt',
        event: 'stop',
        hookId: 'todo-closeout',
        durationMs: 0,
        decision: { haltRun: true, haltApplied: true, stopReason: 'Open todos remain.' },
      }),
    ],
  }

  const { spine, files } = explodeThread(messages, sha256)
  const lines: string[] = []
  // The first turn's `sessionStart` hooks fire detached before any message has
  // been written, so their spine records precede the first message and fold onto
  // it (an orphan attach). Emit them before the first message line to reproduce
  // that first-turn layout.
  for (const run of [
    hookRun({ id: 'hr-session-start', event: 'sessionStart', hookId: 'session-start.sh' }),
    hookRun({
      id: 'hr-session-start-2',
      event: 'sessionStart',
      hookId: 'second-dialect.sh',
    }),
  ]) {
    lines.push(serializeSpineLine(run))
  }
  for (const line of spine) {
    lines.push(serializeSpineLine(line))
    for (const run of runsByAnchor[line.id] ?? []) lines.push(serializeSpineLine(run))
  }

  const dir = join(e2eWorkspaceDir(), projectId, threadId)
  removeE2eTree(dir)
  mkdirSync(dir, { recursive: true })
  for (const file of [...files, ...blobs]) {
    const full = join(dir, file.ref)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, file.contents)
  }
  writeFileSync(join(dir, 'events.jsonl'), `${lines.join('\n')}\n`)
  const meta = {
    id: threadId,
    title: 'Hook cards',
    status: 'idle',
    usage: { inputTokens: 0, outputTokens: 0 },
    createdAt: now,
    updatedAt: now + 3,
  }
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta)}\n`)

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
  })
  seedDeveloperModeSetting(options?.developerMode ?? true)
}

export function seedCodeBlockCopyFixture(workspaceRoot: string): void {
  const projectId = 'e2e-code-block-copy-project'
  const threadId = 'e2e-code-block-copy-thread'
  const content = [
    'Use this helper:',
    '',
    '```typescript',
    'export function greet(name: string) {',
    '  return `Hello, ${name}!`',
    '}',
    '```',
    '',
    'Then run:',
    '',
    '```bash',
    'node -e "console.log(424242)"',
    '```',
    '',
    'Or clean up stale profiles first:',
    '',
    '```',
    "find . -maxdepth 1 -name '.wdio-profile-*' -exec rm -rf {} +",
    '```',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Code block copy',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-code-blocks',
            role: 'assistant',
            content,
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

export function seedMermaidDiagramFixture(workspaceRoot: string): void {
  const projectId = 'e2e-mermaid-project'
  const threadId = 'e2e-mermaid-thread'
  const content = [
    'Here is the agent loop:',
    '',
    '```mermaid',
    'graph TD',
    '  User --> Agent',
    '  Agent --> Tools',
    '  Tools --> Agent',
    '```',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    pluginDisabled: pluginDisabledSeed(['copse.mcp-ui-canvas']),
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Mermaid diagram',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-mermaid',
            role: 'assistant',
            content,
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** Seeded thread with context snapshot and token usage for footer doughnut validation. */
export function seedContextWheelFixture(workspaceRoot: string, conversationTokens = 54_000): void {
  const projectId = 'e2e-context-wheel-project'
  const threadId = 'e2e-context-wheel-thread'
  const conversationBudget = 180_000
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Context wheel test',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-1',
            role: 'user',
            content: 'Explain this codebase.',
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 1200, outputTokens: 800 },
        contextSnapshot: {
          contextWindow: 200_000,
          conversationBudget,
          conversationTokens,
          fillRatio: conversationTokens / conversationBudget,
          updatedAt: Date.now(),
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** One group of identical classifier calls to append to a seeded thread. */
export interface SeededClassifierCalls {
  subject: 'shell-scope' | 'shell-tier' | 'terminal-read'
  /** The classifier or model that answered. */
  engine: string
  /** The verdict label it gave; null for a call that produced none. */
  label: string | null
  latencyMs: number
  count: number
  inputTokens?: number
  outputTokens?: number
}

/**
 * Append `classifier-call` decision lines to an already-seeded thread's spine,
 * the way the permission gate and screening paths write them, so the footer's
 * classifier section has real on-disk data to read. Call after the thread has
 * been seeded (`writeSeedConfig`), which rewrites its `events.jsonl`.
 */
export function seedClassifierCalls(
  projectId: string,
  threadId: string,
  groups: SeededClassifierCalls[],
): void {
  const now = Date.now()
  const lines: string[] = []
  let n = 0
  for (const group of groups) {
    for (let i = 0; i < group.count; i += 1) {
      n += 1
      lines.push(
        JSON.stringify({
          v: 1,
          type: 'decision',
          id: `seed-classifier-call-${String(n)}`,
          at: now + n,
          kind: 'classifier-call',
          actor: 'classifier',
          verdict: group.label === null ? 'ask' : 'classified',
          subject: group.subject,
          source: group.engine,
          latencyMs: group.latencyMs,
          threadId,
          ...(group.label === null ? {} : { scope: group.label }),
          ...(group.inputTokens === undefined ? {} : { inputTokens: group.inputTokens }),
          ...(group.outputTokens === undefined ? {} : { outputTokens: group.outputTokens }),
        }),
      )
    }
  }
  appendFileSync(
    join(e2eWorkspaceDir(), projectId, threadId, 'events.jsonl'),
    `${lines.join('\n')}\n`,
  )
}

/**
 * Flip Developer mode for a spec that seeds its own project/thread and so has
 * no use for {@link seedDeveloperModeFixture}'s conversation. Writes the same
 * pinned appearance defaults as {@link resetUserData}, so call it *after* that
 * reset — not before, or the reset overwrites it.
 */
export function seedDeveloperModeSetting(
  developerMode: boolean,
  settings: Record<string, unknown> = {},
): void {
  writeSettings({ ...settings, developerMode })
}

/** Populated conversation used to validate Developer mode's diagnostic surfaces. */
export function seedDeveloperModeFixture(
  workspaceRoot: string,
  developerMode: boolean,
  settings: Record<string, unknown> = {},
): void {
  const projectId = 'e2e-developer-mode-project'
  const threadId = 'e2e-developer-mode-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Developer diagnostics',
        status: 'idle',
        messages: [
          {
            id: 'developer-mode-user-message',
            role: 'user',
            content: 'This persisted conversation can be exported.',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 100, outputTokens: 20 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
  writeSettings({ ...settings, developerMode })
}

/** ACP thread whose context snapshot represents a `usage_update` from the agent. */
export function seedAcpUsageUpdateFixture(workspaceRoot: string): void {
  const projectId = 'e2e-acp-usage-update-project'
  const threadId = 'e2e-acp-usage-update-thread'
  const contextWindow = 200_000
  const used = 80_000
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSettings({
    registeredAcpAgents: [
      {
        id: 'claude-agent-acp',
        title: 'Claude',
        command: 'claude-agent-acp',
        enabled: true,
        availableModels: [{ value: 'default', label: 'Default' }],
      },
    ],
  })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'ACP context usage',
        status: 'idle',
        model: 'acp:claude-agent-acp#default',
        messages: [
          {
            id: 'msg-user-acp-usage',
            role: 'user',
            content: 'Inspect the project.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-acp-usage',
            role: 'assistant',
            content: 'I inspected the project and summarized the relevant files.',
            toolCalls: [],
            createdAt: now + 1,
          },
        ],
        usage: { inputTokens: 544, outputTokens: 285 },
        contextSnapshot: {
          contextWindow,
          conversationBudget: contextWindow,
          conversationTokens: used,
          fillRatio: used / contextWindow,
          source: 'agent-reported',
          updatedAt: now + 1,
        },
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
}

/**
 * Thread with provider-reported usage (cache split + two models) so the footer
 * token counter has a full in/out/cost hover tooltip to render.
 */
export function seedFooterUsageFixture(workspaceRoot: string): void {
  const projectId = 'e2e-footer-usage-project'
  const threadId = 'e2e-footer-usage-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Footer usage tooltip',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        messages: [
          {
            id: 'msg-user-footer-usage',
            role: 'user',
            content: 'Summarise the repository.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-footer-usage',
            role: 'assistant',
            content: 'Here is a summary of the repository layout.',
            // Carries its own usage record, which the tooltip aggregates into
            // the "Subagents" line.
            toolCalls: [
              {
                id: 'tool-explore-footer-usage',
                name: 'explore',
                args: { prompt: 'Map the renderer views' },
                status: 'done',
                result: 'Mapped the renderer views.',
                // Runs on a local model — this is the #2464 scenario: a paid
                // cloud parent whose exploring subagent reads as free.
                subagent: {
                  id: 'subagent-footer-usage',
                  kind: 'explore',
                  status: 'done',
                  prompt: 'Map the renderer views',
                  summary: 'Mapped the renderer views.',
                  messages: [],
                  model: 'lmstudio:qwen',
                  usage: { inputTokens: 800_000, outputTokens: 15_000 },
                },
              },
              {
                id: 'tool-paid-explore-footer-usage',
                name: 'explore',
                args: { prompt: 'Check the main-process services' },
                status: 'done',
                result: 'Checked the main-process services.',
                // A paid subagent with cache usage pins the accounting boundary:
                // its cache and cost belong to the explicitly whole-thread group,
                // never the subagent-excluded headline group.
                subagent: {
                  id: 'paid-subagent-footer-usage',
                  kind: 'explore',
                  status: 'done',
                  prompt: 'Check the main-process services',
                  summary: 'Checked the main-process services.',
                  messages: [],
                  model: 'claude-haiku-4-5',
                  usage: {
                    inputTokens: 400_000,
                    outputTokens: 10_000,
                    cacheReadTokens: 300_000,
                    cacheCreationTokens: 50_000,
                  },
                },
              },
            ],
            createdAt: now + 1,
          },
        ],
        // 82% of the window: the ring is amber and the hover carries a context
        // section above the usage and subagent rows.
        contextSnapshot: {
          contextWindow: 200_000,
          conversationBudget: 200_000,
          conversationTokens: 164_000,
          fillRatio: 0.82,
          updatedAt: now,
        },
        usage: {
          inputTokens: 13_300_000,
          outputTokens: 221_000,
          cacheReadTokens: 11_700_000,
          cacheCreationTokens: 530_000,
          byModel: {
            'claude-sonnet-4-6': {
              inputTokens: 12_100_000,
              outputTokens: 196_000,
              cacheReadTokens: 11_400_000,
              cacheCreationTokens: 480_000,
            },
            'lmstudio:qwen': { inputTokens: 800_000, outputTokens: 15_000 },
            'claude-haiku-4-5': {
              inputTokens: 400_000,
              outputTokens: 10_000,
              cacheReadTokens: 300_000,
              cacheCreationTokens: 50_000,
            },
          },
        },
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
}

/** Action-first ACP authentication failure rendered as structured Markdown. */
export function seedAcpAuthErrorFixture(workspaceRoot: string): void {
  const projectId = 'e2e-acp-auth-error-project'
  const threadId = 'e2e-acp-auth-error-thread'
  const now = Date.now()
  const claudeContent = [
    '> [!WARNING]',
    '> **Claude sign-in expired**',
    '>',
    '> This turn couldn’t run because Claude’s saved credentials are no longer valid.',
    '',
    '**To continue**',
    '',
    '1. Run `claude-agent-acp --cli auth login` in a terminal.',
    '2. Finish signing in, then re-send your message.',
    '',
    '> Copse’s built-in provider credentials are not automatically shared with external agents. Configure credentials for the agent itself, or set `ANTHROPIC_API_KEY` for Claude in Settings → General → Coding agents.',
    '',
    '**Technical details**',
    '',
    '```text',
    'ACP error -32603 (Internal error): Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
    'Details: {"errorKind":"authentication_failed"}',
    '```',
  ].join('\n')
  const cursorContent = [
    '> [!WARNING]',
    '> **Cursor sign-in expired**',
    '>',
    '> This turn couldn’t run because Cursor’s saved credentials are no longer valid.',
    '',
    '**To continue**',
    '',
    '1. Run `cursor-agent login` in a terminal.',
    '2. Finish signing in, then re-send your message.',
    '',
    '> Copse’s built-in provider credentials are not automatically shared with external agents. Configure credentials for the agent itself, or set `CURSOR_SESSION_TOKEN` for Cursor in Settings → General → Coding agents.',
    '',
    '**Technical details**',
    '',
    '```text',
    'ACP error -32603 (Internal error): Cursor session was rejected (expired WorkosCursorSessionToken). Re-sign in to Cursor or refresh CURSOR_SESSION_TOKEN from cursor.com cookies.',
    '```',
  ].join('\n')
  const codexContent = [
    '> [!WARNING]',
    '> **Codex sign-in expired**',
    '>',
    '> This turn couldn’t run because Codex’s saved credentials are no longer valid.',
    '',
    '**To continue**',
    '',
    '1. Run `codex-acp cli login` in a terminal.',
    '2. Finish signing in, then re-send your message.',
    '',
    '> Copse’s built-in provider credentials are not automatically shared with external agents. Configure credentials for the agent itself, or set `CODEX_API_KEY` or `OPENAI_API_KEY` for Codex in Settings → General → Coding agents.',
    '',
    '**Technical details**',
    '',
    '```text',
    'ACP error -32603 (Internal error): account/read failed: workspace routing discovery unauthorized (401)',
    '```',
  ].join('\n')
  // #4147: Claude Code's start-up organization check (managed
  // `forceLoginOrgUUID`) could not verify the token of a sandboxed agent.
  // Text is `classifyAgentError`'s output on macOS for the adapter's
  // exit-code-1 report from a seatbelted agent, with stderr cut to its first
  // line so the message fits one capture.
  const claudeOrgContent = [
    '> [!WARNING]',
    '> **Claude couldn’t verify its sign-in**',
    '>',
    '> This turn couldn’t run because Claude couldn’t confirm its saved sign-in.',
    '',
    'Claude checks its sign-in against your organization’s policy when it starts. When that fails, its access token has usually expired: inside Copse’s sandbox it can renew the token but can’t save the new one to the macOS Keychain. If your network was down instead, re-send your message once it’s back.',
    '',
    '**To continue**',
    '',
    '1. Run `claude-agent-acp --cli auth login` in a terminal.',
    '2. Finish signing in, then re-send your message.',
    '',
    '> Copse’s built-in provider credentials are not automatically shared with external agents. Configure credentials for the agent itself, or set `ANTHROPIC_API_KEY` for Claude in Settings → General → Coding agents.',
    '',
    '**Technical details**',
    '',
    '```text',
    'ACP error -32603 (Internal error): Internal error',
    'Details: Claude Code process exited with code 1. stderr: Unable to verify organization for the current authentication token.',
    '```',
  ].join('\n')
  // Claude Code 2.1.330 would not renew an expired access token because the
  // sandbox's read-only Keychain refused the save. Text is `classifyAgentError`'s
  // output on macOS for a seatbelted agent.
  const claudeStoreRefusedContent = [
    '> [!WARNING]',
    '> **Claude couldn’t renew its sign-in**',
    '>',
    '> This turn couldn’t run because Claude’s access token expired and Claude couldn’t save a renewed one.',
    '',
    'Copse’s sandbox lets Claude read the macOS Keychain but not write to it. Your sign-in itself is still valid.',
    '',
    '**To continue**',
    '',
    '1. Run `claude-agent-acp --cli auth login` in a terminal. Signing in outside Copse’s sandbox saves a fresh token.',
    '2. Finish signing in, then re-send your message.',
    '',
    '> Using Claude outside Copse renews the token too. To stop this recurring, run `claude setup-token` and set its token as `CLAUDE_CODE_OAUTH_TOKEN` for Claude in Settings → General → Coding agents.',
    '',
    '**Technical details**',
    '',
    '```text',
    "ACP error -32603 (Internal error): Failed to refresh OAuth token: can't save to the Keychain. If locked, run `security unlock-keychain`. If sandboxed, use `claude setup-token`. Otherwise, retry, then `claude auth login`",
    'Details: {"errorKind":"invalid_request"}',
    '```',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'ACP authentication failure',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-acp-auth',
            role: 'user',
            content: 'Inspect the MDN reference for this API.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-acp-auth',
            role: 'assistant',
            content: claudeContent,
            toolCalls: [],
            createdAt: now + 1,
          },
          {
            id: 'msg-user-cursor-auth',
            role: 'user',
            content: 'Try the same request with Cursor.',
            toolCalls: [],
            createdAt: now + 2,
          },
          {
            id: 'msg-assistant-cursor-auth',
            role: 'assistant',
            content: cursorContent,
            toolCalls: [],
            createdAt: now + 3,
          },
          {
            id: 'msg-user-codex-auth',
            role: 'user',
            content: 'Try the request with Codex.',
            toolCalls: [],
            createdAt: now + 4,
          },
          {
            id: 'msg-assistant-codex-auth',
            role: 'assistant',
            content: codexContent,
            toolCalls: [],
            createdAt: now + 5,
          },
          {
            id: 'msg-user-claude-org-auth',
            role: 'user',
            content: 'Try it again with Claude.',
            toolCalls: [],
            createdAt: now + 6,
          },
          {
            id: 'msg-assistant-claude-org-auth',
            role: 'assistant',
            content: claudeOrgContent,
            toolCalls: [],
            createdAt: now + 7,
          },
          {
            id: 'msg-user-claude-store-refused',
            role: 'user',
            content: 'Keep going with Claude.',
            toolCalls: [],
            createdAt: now + 8,
          },
          {
            id: 'msg-assistant-claude-store-refused',
            role: 'assistant',
            content: claudeStoreRefusedContent,
            toolCalls: [],
            createdAt: now + 9,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 9,
      },
    ],
  })
}

/** ACP turn that exhausted its one recovery attempt without producing final prose. */
export function seedAcpUnfinishedTurnFixture(workspaceRoot: string): void {
  const projectId = 'e2e-acp-unfinished-project'
  const threadId = 'e2e-acp-unfinished-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'ACP unfinished turn recovery',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-acp-unfinished',
            role: 'user',
            content: 'Update the Selenium ADR with the spec findings.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-acp-tools',
            role: 'assistant',
            content:
              'Confirmed the key spec facts. Let me check the upstream issue before I write.',
            toolCalls: [
              {
                id: 'tc-acp-upstream-search',
                name: 'run_shell',
                args: { command: 'rg "WebDriver BiDi" docs/' },
                status: 'error',
                result: ACP_CANCELLED_TOOL_CALL_RESULT,
                kind: 'search',
              },
            ],
            createdAt: now + 1,
          },
          {
            id: 'msg-assistant-acp-fallback',
            role: 'assistant',
            content:
              'The external agent stopped after using its tools without providing a final result. Send “continue” to resume.',
            turnOutcome: {
              status: 'failed',
              stopReason: 'error',
              rawStopReason: 'end_turn',
              source: 'host',
              executor: 'acp',
              provider: 'claude-agent-acp',
              model: 'acp:claude-agent-acp#opus[1m]',
              lastEvent: 'text',
              recovery: {
                reason: 'ended_after_tools',
                attempted: true,
                recovered: false,
              },
              endedAt: now + 2,
            },
            toolCalls: [],
            createdAt: now + 2,
          },
        ],
        usage: { inputTokens: 800, outputTokens: 120 },
        createdAt: now,
        updatedAt: now + 2,
      },
    ],
  })
}

/** A user prompt interrupted an ACP tool burst; the agent must still read the uncertain result. */
export function seedAcpPromptInterruptedFixture(workspaceRoot: string): void {
  const projectId = 'e2e-acp-prompt-interrupted-project'
  const threadId = 'e2e-acp-prompt-interrupted-thread'
  const now = Date.now()
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'ACP prompt interruption',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-acp-original',
            role: 'user',
            content: 'Check the documentation references.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-acp-first-step',
            role: 'assistant',
            content: 'Checking the references.',
            toolCalls: [
              {
                id: 'tc-acp-first-read',
                name: 'mcp.copse.read_file',
                args: { path: 'docs/first.md' },
                status: 'done',
                result: 'First reference found.',
              },
              {
                id: 'tc-acp-second-read',
                name: 'mcp.copse.read_file',
                args: { path: 'docs/second.md' },
                status: 'done',
                result: 'Second reference found.',
              },
            ],
            createdAt: now + 1,
          },
          {
            id: 'msg-assistant-acp-interrupted-step',
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-acp-interrupted-read',
                name: 'mcp.copse.read_file',
                args: { path: 'docs/third.md' },
                status: 'error',
                result: ACP_CANCELLED_TOOL_CALL_RESULT,
              },
              {
                id: 'tc-acp-completed-audit',
                name: 'Sandbox Network Audit',
                args: {},
                status: 'done',
                result: 'No network access.',
              },
            ],
            turnOutcome: {
              status: 'cancelled',
              stopReason: 'cancelled',
              source: 'user',
              executor: 'acp',
              provider: 'codex-acp',
              model: 'acp:codex-acp#gpt-5.6-sol',
              // Recorded by the renderer when a queued prompt was sent now.
              userAbort: 'send_now',
              // Send-now queues the human bubble before cancellation settles.
              endedAt: now + 4,
            },
            createdAt: now + 2,
          },
          {
            id: 'msg-user-acp-followup',
            role: 'user',
            content: 'Change the markdown reference instead.',
            toolCalls: [],
            createdAt: now + 3,
          },
        ],
        usage: { inputTokens: 800, outputTokens: 120 },
        createdAt: now,
        updatedAt: now + 4,
      },
    ],
  })
}

export function seedPortraitRightPanelFixture(
  workspaceRoot: string,
  autoPortraitRightPanel: boolean,
  windowBounds: { width: number; height: number } = { width: 760, height: 1180 },
  options?: {
    okfMemoriesEnabled?: boolean
    /**
     * Opt into the `copse.roadmap-plans` pack (Roadmap pane), which ships off
     * (see `seedEmptyProject`).
     */
    roadmapPlansEnabled?: boolean
    /** Pin panel placement; `bottom` forces portrait chrome without a tall window. */
    rightPanelPosition?: 'auto' | 'side' | 'bottom'
  },
): void {
  const projectId = 'e2e-portrait-right-panel-project'
  const threadId = 'e2e-portrait-right-panel-thread'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    // The Memories and Roadmap panes are gated by their packs; seed the
    // `pluginDisabled` list the host reads (mirrors `seedEmptyProject`).
    pluginDisabled: pluginDisabledSeed([
      ...(options?.roadmapPlansEnabled ? ['copse.roadmap-plans'] : []),
      ...(options?.okfMemoriesEnabled ? ['copse.okf-memories'] : []),
    ]),
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Portrait right panel layout',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-portrait-layout',
            role: 'user',
            content: 'Open the right panel in a portrait window.',
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
  writeSettings({
    autoPortraitRightPanel,
    windowBounds,
    ...(options?.rightPanelPosition !== undefined
      ? { rightPanelPosition: options.rightPanelPosition }
      : {}),
  })
}

/**
 * Thread with a completed post-turn review for the inline-review-card e2e (#480).
 * The review is anchored to the assistant message that concluded its turn and
 * must render INSIDE the scrolling `.messages-list` as that message's next
 * sibling (not pinned in a sibling `.conversation-review-host`), so the later
 * follow-up user message stays BELOW it — proving the card sits in position in
 * the transcript rather than at the bottom of the conversation.
 */
export function seedReviewInlineFixture(workspaceRoot: string): void {
  const projectId = 'e2e-review-inline-project'
  const threadId = 'e2e-review-inline-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Inline review test',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-review',
            role: 'user',
            content: 'Add a null check to the JSON parser.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-review',
            role: 'assistant',
            content: 'Added the null guard and a regression test for empty input.',
            toolCalls: [],
            review: {
              status: 'done',
              summary:
                'Reviewed the change to `src/parser.ts`. The null guard is correct and the new test covers the empty-input case. No issues found.',
              issuesFound: false,
            },
            createdAt: now + 1,
          },
          {
            id: 'msg-user-followup',
            role: 'user',
            content: 'Thanks — that looks right.',
            toolCalls: [],
            createdAt: now + 2,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 2,
      },
    ],
  })
}

/**
 * Thread with a completed two-model comparison for the inline-comparison-card
 * e2e. The comparison card mirrors the review card: it must render INSIDE the
 * scrolling `.messages-list` as its last child, with the two reviewer columns,
 * the judge synthesis, and the cost line all present.
 */
export function seedComparisonInlineFixture(workspaceRoot: string): void {
  const projectId = 'e2e-comparison-inline-project'
  const threadId = 'e2e-comparison-inline-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Inline comparison test',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-comparison',
            role: 'user',
            content: 'Add a null check to the JSON parser.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-comparison',
            role: 'assistant',
            content: 'Added the null guard and a regression test for empty input.',
            toolCalls: [],
            createdAt: now + 1,
          },
        ],
        comparison: {
          status: 'done',
          models: { a: 'gpt-5', b: 'claude-opus-4-8', judge: 'claude-opus-4-8' },
          reviewA:
            'The null guard in `src/parser.ts` is correct. Consider also handling a whitespace-only string.',
          reviewB:
            'Looks correct and the new test covers the empty-input case. No blocking issues.',
          synthesis:
            'Both agree the guard is correct. Only A flags whitespace-only input as an untested edge case — worth a quick follow-up test.',
          cost: '~$0.04',
        },
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
}

export function seedComparisonErrorFixture(workspaceRoot: string): void {
  const projectId = 'e2e-comparison-error-project'
  const threadId = 'e2e-comparison-error-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Failed comparison test',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-comparison-error',
            role: 'user',
            content: 'Add a null check to the JSON parser.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-comparison-error',
            role: 'assistant',
            content: 'Added the null guard and a regression test for empty input.',
            toolCalls: [],
            createdAt: now + 1,
          },
        ],
        comparison: {
          status: 'error',
          models: { a: 'gpt-5', b: 'claude-opus-4-8', judge: 'claude-opus-4-8' },
          reviewA: '',
          reviewB: '',
          synthesis: '',
          error: 'Model comparison failed: spend approval declined.',
        },
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
}

/**
 * Thread with a completed Copse Reviewer report for the findings-card e2e: a
 * confirmed finding with reproducer and command evidence, a finding that
 * survived the challenger, and one the user dismissed earlier. The card must
 * render INSIDE the scrolling `.messages-list` as its last child.
 */
export function seedReviewReportFixture(workspaceRoot: string): void {
  const projectId = 'e2e-review-report-project'
  const threadId = 'e2e-review-report-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Review report test',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-review-report',
            role: 'user',
            content: 'Make add and the retry timer handle the edge cases.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-review-report',
            role: 'assistant',
            content: 'Updated `src/math.ts` and `src/timer.ts`.',
            toolCalls: [],
            createdAt: now + 1,
          },
        ],
        reviewReport: {
          status: 'done',
          startedAt: now + 2,
          models: { reviewer: 'gpt-5', challenger: 'claude-opus-4-8' },
          lenses: ['correctness'],
          baseRef: 'HEAD',
          headCommit: 'abc1234def',
          dirtyWorkingTree: true,
          execution: {
            backend: 'os-sandbox',
            strength: 'os-sandbox',
            executed: true,
            reason: 'own diff behind the OS sandbox',
          },
          checks: [
            { kind: 'build', verdict: 'clean' },
            { kind: 'typecheck', verdict: 'clean' },
            { kind: 'lint', verdict: 'clean' },
            { kind: 'test', verdict: 'regressed' },
          ],
          notChecked: [],
          findings: [
            {
              id: '0123456789abcdef',
              path: 'src/math.ts',
              startLine: 3,
              endLine: 3,
              claim: 'add subtracts its second argument instead of adding it.',
              class: 'contract',
              severity: 'high',
              confidence: 'high',
              verdict: {
                status: 'confirmed',
                reason: 'The reproducer fails on head and passes on base.',
              },
              raisedBy: ['gpt-5 (correctness)'],
              corroboratedBy: ['stage0'],
              challengedBy: [],
              evidence: [
                {
                  kind: 'reproducer',
                  testPath: '.copse-review/add.test.cjs',
                  failsOnHead: true,
                  passesOnBase: true,
                },
                {
                  kind: 'command',
                  command: 'node .copse-review/add.test.cjs',
                  target: 'head',
                  exitCode: 1,
                  excerpt: 'AssertionError [ERR_ASSERTION]: 3 !== -1',
                },
              ],
              anchoredText: 'export const add = (a: number, b: number): number => a - b',
            },
            {
              id: 'fedcba9876543210',
              path: 'src/timer.ts',
              startLine: 10,
              endLine: 14,
              claim: 'The retry timeout is never cleared when the promise rejects.',
              class: 'resource',
              severity: 'medium',
              confidence: 'medium',
              verdict: {
                status: 'unverified',
                reason: 'Survived challenge: the rejection path returns before clearTimeout.',
              },
              raisedBy: ['gpt-5 (correctness)'],
              corroboratedBy: [],
              challengedBy: ['claude-opus-4-8'],
              evidence: [{ kind: 'citation', path: 'src/timer.ts', startLine: 10, endLine: 14 }],
              anchoredText:
                'const timer = setTimeout(reject, ms)\nreturn promise.then((value) => {\n  clearTimeout(timer)\n  return value\n})',
            },
            {
              id: '1111222233334444',
              path: 'src/format.ts',
              startLine: 2,
              claim: 'formatTotal drops the currency symbol for negative amounts.',
              class: 'contract',
              severity: 'low',
              confidence: 'low',
              verdict: {
                status: 'unverified',
                reason: 'One reviewer raised it; nothing verified it.',
              },
              raisedBy: ['gpt-5 (correctness)'],
              corroboratedBy: [],
              challengedBy: [],
              evidence: [{ kind: 'citation', path: 'src/format.ts', startLine: 2, endLine: 4 }],
              dismissed: true,
            },
          ],
          appendix: 1,
          refuted: 1,
          reviewers: [
            {
              model: 'gpt-5',
              lens: 'correctness',
              outcome: 'completed',
              candidates: 4,
              summary: 'Checked src/math.ts, src/timer.ts and src/format.ts; ran the tests.',
            },
          ],
          verification: {
            attempted: 3,
            confirmed: 1,
            refuted: 1,
            survived: 1,
            undetermined: 0,
            skipped: 0,
          },
          durationMs: 84_000,
          cost: '~$0.06',
        },
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 2,
      },
    ],
  })
}

/** Thread with a completed CI investigator subagent tool card for visual validation. */
export function seedCiInvestigatorFixture(workspaceRoot: string): void {
  const projectId = 'e2e-ci-investigator-project'
  const threadId = 'e2e-ci-investigator-thread'
  const summary = [
    '**Failing check:** `CI / check`',
    '',
    '**Root cause:** `npm run typecheck` failed — `src/main/foo.ts:12` calls `bar()` with a missing argument.',
    '',
    '**Suggested fix:** pass the required `id` argument to `bar()` in `src/main/foo.ts`.',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'CI investigator display test',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-ci',
            role: 'assistant',
            content: 'I investigated the failing CI and found the root cause.',
            toolCalls: [
              {
                id: 'tc-investigate-ci-1',
                name: 'investigate_ci',
                args: { pr_number: 42 },
                status: 'done',
                result: summary,
                subagent: {
                  id: 'sub-ci-1',
                  kind: 'investigate_ci',
                  status: 'done',
                  prompt: 'Investigate CI failures for PR #42',
                  summary,
                  messages: [
                    {
                      id: 'sub-ci-msg-1',
                      createdAt: Date.now(),
                      role: 'assistant',
                      content: 'Reading the **failing run logs** for PR #42.',
                      toolCalls: [
                        {
                          id: 'inner-run-list-1',
                          name: 'gh_run_list',
                          args: { failed_only: true },
                          status: 'done',
                          result: '#1234 CI: FAILURE (feature @ abcdef1)',
                        },
                        {
                          id: 'inner-run-view-1',
                          name: 'gh_run_view',
                          args: { run_id: 1234 },
                          status: 'done',
                          result: 'src/main/foo.ts(12,3): error TS2554: Expected 1 argument.',
                        },
                      ],
                    },
                    {
                      id: 'sub-ci-msg-2',
                      createdAt: Date.now(),
                      role: 'assistant',
                      content: summary,
                      toolCalls: [],
                    },
                  ],
                },
              },
            ],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

const GIT_CHANGES_FIXTURE_ROOT = join(process.cwd(), 'tests/fixtures/git-changes-repo')

function buildLargeStagedFile(value: number): string {
  const lines = [
    '// Copyright notice',
    '// Baseline module used by git changes e2e',
    '',
    'export const metadata = { version: 1, kind: "demo" }',
  ]
  for (let i = 1; i <= 25; i++) {
    lines.push(`export function helper${String(i)}(): number { return ${String(i)}; }`)
  }
  lines.push(`export const value = ${String(value)}`)
  for (let i = 26; i <= 50; i++) {
    lines.push(`export function helper${String(i)}(): number { return ${String(i)}; }`)
  }
  return `${lines.join('\n')}\n`
}

/** Branch the fixture's committed work lives on, ahead of its default branch. */
const GIT_CHANGES_FIXTURE_BRANCH = 'agent-work'

function initGitChangesFixtureRepo(): void {
  const repoRoot = GIT_CHANGES_FIXTURE_ROOT
  mkdirSync(repoRoot, { recursive: true })
  rmSync(join(repoRoot, 'untracked.ts'), { force: true })
  // Neither file belongs in the baseline commit: untracked.ts is the fixture's
  // untracked row, and committed.ts must arrive on the branch ahead of it.
  rmSync(join(repoRoot, 'committed.ts'), { force: true })
  writeFileSync(join(repoRoot, 'staged.ts'), buildLargeStagedFile(1), 'utf8')
  writeFileSync(join(repoRoot, 'unstaged.ts'), 'export const name = "old"\n', 'utf8')
  const git = (...args: string[]): Buffer =>
    execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'e2e@example.com')
  git('config', 'user.name', 'E2E')
  git('config', 'commit.gpgsign', 'false')
  // With no remote, the default branch is read from init.defaultBranch, which
  // otherwise varies by host git config and would leave the Changes panel with
  // nothing to compare committed work against.
  git('config', 'init.defaultBranch', 'main')
  git('add', '.')
  git('commit', '-q', '-m', 'baseline')
  git('branch', '-M', 'main')
}

/**
 * Put a commit on a branch of its own — the state an agent leaves behind when it
 * commits its work, which the Changes panel lists under "Committed" because no
 * pull request carries it yet.
 */
function ensureGitChangesFixtureCommit(): void {
  const repoRoot = GIT_CHANGES_FIXTURE_ROOT
  const git = (...args: string[]): Buffer =>
    execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' })
  const refExists = (ref: string): boolean =>
    spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: repoRoot }).status === 0

  // Idempotent, because a developer's fixture may predate this branch layout:
  // the repo directory survives between runs and only its `.git` is gitignored.
  git('config', 'init.defaultBranch', 'main')
  if (!refExists('main')) git('branch', '-M', 'main')
  if (refExists(GIT_CHANGES_FIXTURE_BRANCH)) {
    git('checkout', '-q', GIT_CHANGES_FIXTURE_BRANCH)
    return
  }
  git('checkout', '-q', '-B', GIT_CHANGES_FIXTURE_BRANCH, 'main')
  writeFileSync(join(repoRoot, 'committed.ts'), 'export const committed = true\n', 'utf8')
  git('add', 'committed.ts')
  git('commit', '-q', '-m', 'agent committed work')
}

/**
 * `git clean -fd`, tolerant of Linux sandbox placeholders that vanish mid-clean.
 *
 * While a writable sandboxed command runs, bwrap creates empty placeholders in
 * the checkout for the mandatory write-deny paths (`.bashrc`, `.vscode`, ...)
 * and ASRT deletes them once no sandboxed command is active. `git clean` lists
 * untracked entries first and then lstat()s each one, dying with "Cannot lstat"
 * if an entry has gone in between (builtin/clean.c). Re-run only for that race
 * on a placeholder path: the next listing no longer contains it. Any other
 * failure, or a vanished path that is not a placeholder, still throws.
 */
function cleanUntracked(repoRoot: string): void {
  const attempts = 3
  for (let attempt = 1; ; attempt += 1) {
    const result = spawnSync('git', ['clean', '-fd'], {
      cwd: repoRoot,
      encoding: 'utf8',
      // The message matched below must not be localized.
      env: { ...process.env, LC_ALL: 'C' },
    })
    if (result.error) throw result.error
    if (result.status === 0) return
    const vanished = /^fatal: Cannot lstat '(.+)': No such file or directory$/m.exec(
      result.stderr,
    )?.[1]
    if (attempt >= attempts || vanished === undefined || !isMandatoryWriteDenyMountPath(vanished)) {
      throw new Error(
        `git clean -fd failed in ${repoRoot} (exit ${String(result.status)}): ${result.stderr.trim()}`,
      )
    }
  }
}

/** Reset the committed git-changes fixture to staged + unstaged + untracked state. */
export function resetGitChangesFixtureState(): void {
  const repoRoot = GIT_CHANGES_FIXTURE_ROOT
  const git = (...args: string[]): Buffer =>
    execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' })
  git('checkout', '-f', 'HEAD')
  cleanUntracked(repoRoot)
  ensureGitChangesFixtureCommit()
  writeFileSync(join(repoRoot, 'staged.ts'), buildLargeStagedFile(2), 'utf8')
  git('add', 'staged.ts')
  writeFileSync(join(repoRoot, 'unstaged.ts'), 'export const name = "new"\n', 'utf8')
  writeFileSync(join(repoRoot, 'untracked.ts'), 'export const fresh = true\n', 'utf8')
}

/**
 * Seeds the stable git-changes fixture as the active project. Returns the repo path.
 */
export function seedGitChangesFixture(options?: { reviewEnabled?: boolean }): string {
  if (!existsSync(join(GIT_CHANGES_FIXTURE_ROOT, '.git'))) {
    initGitChangesFixtureRepo()
  }
  resetGitChangesFixtureState()
  const repoRoot = GIT_CHANGES_FIXTURE_ROOT
  const projectId = 'e2e-git-changes-project'
  const threadId = 'e2e-git-changes-thread'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: repoRoot, name: 'git-workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    workspaceRoot: repoRoot,
    // The Changes header's "Review" is the `copse.review` plugin's level-3
    // contribution; it ships off, so a spec that wants the button lifts it.
    pluginDisabled: pluginDisabledSeed(options?.reviewEnabled ? ['copse.review'] : []),
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Review uncommitted changes',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })

  writeSettings({})

  return repoRoot
}

export function cleanupGitChangesFixture(repoRoot: string): void {
  if (repoRoot === GIT_CHANGES_FIXTURE_ROOT) {
    resetGitChangesFixtureState()
    return
  }
  removeE2eTree(repoRoot)
}

const COMPOSER_DIRTY_WARNING_FIXTURE_ROOT = join(
  process.cwd(),
  'tests/fixtures/composer-dirty-warning-repo',
)

function initComposerDirtyWarningFixtureRepo(): void {
  const repoRoot = COMPOSER_DIRTY_WARNING_FIXTURE_ROOT
  mkdirSync(repoRoot, { recursive: true })
  writeFileSync(join(repoRoot, 'README.md'), '# fixture\n', 'utf8')
  const git = (...args: string[]): Buffer =>
    execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'e2e@example.com')
  git('config', 'user.name', 'E2E')
  git('config', 'commit.gpgsign', 'false')
  // With no remote, the default branch is read from init.defaultBranch, which
  // otherwise varies by host git config.
  git('config', 'init.defaultBranch', 'main')
  git('add', '.')
  git('commit', '-q', '-m', 'baseline')
  git('branch', '-M', 'main')
}

/**
 * Seeds a blank thread against a real repo that has an uncommitted (unstaged)
 * edit, for the composer's dirty-shared-checkout advisory (#2503). The thread
 * has no messages and no `worktreeChoice` yet — the state the composer's
 * first-message checkout gate looks for.
 */
export function seedComposerDirtyWarningFixture(): {
  projectId: string
  threadId: string
  repoRoot: string
} {
  const repoRoot = COMPOSER_DIRTY_WARNING_FIXTURE_ROOT
  if (!existsSync(join(repoRoot, '.git'))) {
    initComposerDirtyWarningFixtureRepo()
  } else {
    execFileSync('git', ['checkout', '-f', 'HEAD'], { cwd: repoRoot, stdio: 'pipe' })
    cleanUntracked(repoRoot)
  }
  // Leave an uncommitted edit so the shared checkout is dirty.
  writeFileSync(join(repoRoot, 'README.md'), '# fixture\n\nuncommitted edit\n', 'utf8')

  const projectId = 'e2e-composer-dirty-warning-project'
  const threadId = 'e2e-composer-dirty-warning-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: repoRoot, name: 'dirty-workspace' }],
    activeProjectId: projectId,
    workspaceRoot: repoRoot,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
    activeThreadId: threadId,
  })

  return { projectId, threadId, repoRoot }
}

export function cleanupComposerDirtyWarningFixture(): void {
  const repoRoot = COMPOSER_DIRTY_WARNING_FIXTURE_ROOT
  execFileSync('git', ['checkout', '-f', 'HEAD'], { cwd: repoRoot, stdio: 'pipe' })
  cleanUntracked(repoRoot)
}

const GIT_IMAGE_FIXTURES = join(process.cwd(), 'tests/e2e/fixtures')

/**
 * Git repo with staged/unstaged/untracked image changes for the Changes panel
 * image preview e2e. Returns the repo path for cleanup.
 */
export function seedGitImageChangesFixture(): string {
  const repoRoot = join(mkdtempSync(join(tmpdir(), 'copse-panel-git-img-')), 'git-image-workspace')
  mkdirSync(repoRoot)
  const git = (...args: string[]): Buffer =>
    execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' })

  git('init', '-q')
  git('config', 'user.email', 'e2e@example.com')
  git('config', 'user.name', 'E2E')
  git('config', 'commit.gpgsign', 'false')

  copyFileSync(join(GIT_IMAGE_FIXTURES, 'git-changes-red.png'), join(repoRoot, 'staged.png'))
  copyFileSync(join(GIT_IMAGE_FIXTURES, 'git-changes-blue.png'), join(repoRoot, 'unstaged.png'))
  git('add', '.')
  git('commit', '-q', '-m', 'baseline')

  // Staged: red → blue.
  copyFileSync(join(GIT_IMAGE_FIXTURES, 'git-changes-blue.png'), join(repoRoot, 'staged.png'))
  git('add', 'staged.png')

  // Unstaged: blue → red.
  copyFileSync(join(GIT_IMAGE_FIXTURES, 'git-changes-red.png'), join(repoRoot, 'unstaged.png'))

  // Untracked new image.
  copyFileSync(join(GIT_IMAGE_FIXTURES, 'git-changes-red.png'), join(repoRoot, 'new.png'))

  const projectId = 'e2e-git-image-changes-project'
  const threadId = 'e2e-git-image-changes-thread'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: repoRoot, name: 'git-image-workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Git image changes test',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })

  return repoRoot
}

/** Long thread so the messages list overflows and scroll-to-bottom can be exercised. */
/** The project store {@link seedScrollToBottomFixture} seeds. */
export const SCROLL_TO_BOTTOM_PROJECT_ID = 'e2e-scroll-bottom-project'

export function seedScrollToBottomFixture(workspaceRoot: string): void {
  const projectId = SCROLL_TO_BOTTOM_PROJECT_ID
  const threadId = 'e2e-scroll-bottom-thread'
  const exchanges = [
    [
      'Where do module errors first become visible to callers?',
      'They become visible at the public entry point, where parsing and dependency failures are translated into the module response shape.',
    ],
    [
      'Which branches currently create duplicate error messages?',
      'The invalid-input, missing-record, and dependency-failure branches each build similar messages with slightly different fields.',
    ],
    [
      'What is the smallest safe refactor for those branches?',
      'Extract a small error-normalization helper and keep each branch responsible only for choosing its error code and context.',
    ],
    [
      'Should the helper change the public error format?',
      'No. It should preserve the current public fields so callers keep receiving the same status, message, and retry guidance.',
    ],
    [
      'How should validation errors differ from dependency failures?',
      'Validation errors should identify the invalid field, while dependency failures should state whether retrying later may succeed.',
    ],
    [
      'Which tests prove malformed input still has a useful message?',
      'Add cases for missing required fields, invalid enum values, and malformed JSON, each asserting the normalized message and code.',
    ],
    [
      'What should the happy-path test cover after the refactor?',
      'Use a valid request with a stubbed dependency result and assert the successful response is unchanged by the new helper.',
    ],
    [
      'Do we need a regression test for retryable failures?',
      'Yes. Simulate a temporary dependency timeout and assert the response marks it retryable without exposing implementation details.',
    ],
    [
      'Where should the helper live?',
      'Keep it beside the module entry point until another consumer needs it; moving it early would widen the change without benefit.',
    ],
    [
      'How can the test names explain the contract?',
      'Name them after observable behavior, such as “returns a retryable error when the lookup times out,” instead of helper internals.',
    ],
    [
      'What documentation needs updating?',
      'Add a short README note describing the stable error fields and when callers should retry a request.',
    ],
    [
      'What should we review before merging this work?',
      'Review the diff for public-message changes, run the focused module tests, then run the broader check if the shared helper changed.',
    ],
  ] as const
  const messages = exchanges.flatMap(([user, assistant], turn) => [
    {
      id: `msg-scroll-${String(turn * 2)}`,
      role: 'user' as const,
      content: user,
      toolCalls: [],
      createdAt: Date.now() + turn * 2,
    },
    {
      id: `msg-scroll-${String(turn * 2 + 1)}`,
      role: 'assistant' as const,
      content: assistant,
      toolCalls: [],
      createdAt: Date.now() + turn * 2 + 1,
    },
  ])

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Review module error handling',
        status: 'idle',
        messages,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** One completed exchange plus a long history so scrolling up during streaming is meaningful. */
/** The project store {@link seedScrollStreamingFixture} seeds. */
export const SCROLL_STREAMING_PROJECT_ID = 'e2e-scroll-stream-project'

export function seedScrollStreamingFixture(workspaceRoot: string): void {
  const projectId = SCROLL_STREAMING_PROJECT_ID
  const threadId = 'e2e-scroll-stream-thread'
  const exchanges = [
    [
      'Can we map the current error paths before touching the module?',
      'Yes. Start with the request parser, then trace validation, lookup, and dependency errors through the public response builder.',
    ],
    [
      'Which response fields must stay stable for callers?',
      'Keep the status, machine-readable code, message, and retry guidance stable so existing clients do not need coordinated changes.',
    ],
    [
      'What makes the error branches difficult to test today?',
      'Each branch assembles its own message, so tests repeat setup and can miss small differences in the final response shape.',
    ],
    [
      'Would one normalization helper hide useful context?',
      'Not if callers pass the error code and a small context object; the helper can format common fields while branches retain their specifics.',
    ],
    [
      'How should we test a missing record?',
      'Stub the lookup to return no record and assert the response is non-retryable, identifies the requested resource, and omits internal paths.',
    ],
    [
      'What is the best test for a transient dependency error?',
      'Simulate a timeout and assert the returned guidance says the request can be retried while preserving the dependency error code.',
    ],
    [
      'Can the parser tests share fixtures after the refactor?',
      'They can share request builders, but keep each assertion focused on one observable error contract so failures remain easy to diagnose.',
    ],
    [
      'Should the README list every error code?',
      'Document the stable fields and retry behavior, then link to the API reference for the complete code list.',
    ],
    [
      'What checks should run before we merge?',
      'Run the focused module tests first, review the normalized error snapshots, then run the repository check before merging.',
    ],
    [
      'What follow-up would improve this area after the refactor?',
      'Consider structured error telemetry separately once the response contract is stable and the existing tests cover the main failure modes.',
    ],
  ] as const
  const history = exchanges.flatMap(([user, assistant], turn) => [
    {
      id: `msg-history-${String(turn * 2)}`,
      role: 'user' as const,
      content: user,
      toolCalls: [],
      createdAt: Date.now() + turn * 2,
    },
    {
      id: `msg-history-${String(turn * 2 + 1)}`,
      role: 'assistant' as const,
      content: assistant,
      toolCalls: [],
      createdAt: Date.now() + turn * 2 + 1,
    },
  ])
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Plan error-handling tests',
        status: 'idle',
        messages: history,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

export function seedUnicodeChatFixture(workspaceRoot: string): { content: string } {
  const projectId = 'e2e-unicode-chat-project'
  const content = [
    'Symbols: ✓ ∑ → ∞',
    'CJK: 你好世界 · 日本語 · 한국어',
    'Arabic: مرحبا بالعالم',
    'Devanagari: नमस्ते दुनिया',
    'Emoji: 👩🏽‍💻 🌲',
  ].join('\n\n')
  const now = Date.now()
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: 'e2e-unicode-chat-thread',
        title: 'Unicode fallback coverage',
        status: 'idle',
        messages: [
          {
            id: 'msg-unicode-assistant',
            role: 'assistant',
            content,
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
  return { content }
}

export function seedTodoPlanFixtures(workspaceRoot: string): {
  planThreadTitle: string
  noPlanThreadTitle: string
} {
  const projectId = 'e2e-todo-project'
  const planThreadId = 'e2e-todo-thread'
  const noPlanThreadId = 'e2e-todo-no-plan-thread'
  const planThreadTitle = 'Todo display test'
  const noPlanThreadTitle = 'No plan thread'
  const todos = [
    { id: 'todo-1', content: 'Refactor renderer.ts fence extraction', status: 'completed' },
    { id: 'todo-2', content: 'Add mermaid lazy loader + post-render hook', status: 'in_progress' },
    {
      id: 'todo-3',
      content: 'Add CSS, unit tests, and e2e coverage',
      status: 'pending',
      assignedModel: 'local',
      check: { kind: 'typecheck' },
    },
    { id: 'todo-4', content: 'Run npm run check + build/e2e', status: 'pending' },
    { id: 'todo-5', content: 'Create GitHub issue for diagram steering', status: 'pending' },
  ]
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: planThreadId,
        title: planThreadTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-user-todo',
            role: 'user',
            content: 'Implement mermaid and open an issue for diagram steering.',
            toolCalls: [],
            createdAt: Date.now(),
          },
          {
            id: 'msg-assistant-todo',
            role: 'assistant',
            content: 'Working through the plan.',
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        todos,
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now() + 2,
        updatedAt: Date.now() + 2,
      },
      {
        id: noPlanThreadId,
        title: noPlanThreadTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-user-no-plan',
            role: 'user',
            content: 'What files are in src/?',
            toolCalls: [],
            createdAt: Date.now(),
          },
          {
            id: 'msg-assistant-no-plan',
            role: 'assistant',
            content: 'I can list the src directory for you.',
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now() + 1,
        updatedAt: Date.now() + 1,
      },
    ],
  })
  return { planThreadTitle, noPlanThreadTitle }
}

/** Running thread with a queued follow-up message for edit / send-now e2e. */
export function seedQueuedMessageFixture(workspaceRoot: string): {
  threadId: string
  queuedMessageId: string
  queuedText: string
} {
  const projectId = 'e2e-queued-message-project'
  const threadId = 'e2e-queued-message-thread'
  const queuedMessageId = 'msg-user-queued'
  const queuedText = 'Then add unit tests for the parser.'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Queued message edit',
        status: 'running',
        messages: [
          {
            id: 'msg-user-first',
            role: 'user',
            content: 'Refactor the JSON parser.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-first',
            role: 'assistant',
            content: 'Working on the refactor now…',
            toolCalls: [],
            createdAt: now + 1,
          },
          {
            id: queuedMessageId,
            role: 'user',
            content: queuedText,
            toolCalls: [],
            createdAt: now + 2,
          },
        ],
        pendingMessages: [
          {
            messageId: queuedMessageId,
            payload: { content: queuedText, invokedSkills: [], priorTodos: [] },
            createdAt: now + 2,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 2,
      },
    ],
  })
  return { threadId, queuedMessageId, queuedText }
}

/** Historical machine turn plus an idle composer for the live queue-attribution visual eval. */
export function seedMachineTurnAttributionFixture(workspaceRoot: string): void {
  const projectId = 'e2e-machine-turn-attribution-project'
  const threadId = 'e2e-machine-turn-attribution-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Background continuation',
        status: 'idle',
        model: 'claude-sonnet-4-6',
        messages: [
          {
            id: 'msg-user-background-task',
            role: 'user',
            content: 'Run the focused checks in the background.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-background-task',
            role: 'assistant',
            content: 'The focused checks completed successfully.',
            toolCalls: [],
            createdAt: now + 1,
          },
          {
            id: 'msg-machine-continuation',
            role: 'user',
            content: 'Review the completed checks and continue with any remaining work.',
            toolCalls: [],
            origin: { kind: 'machine', operationId: 'background-checks-17' },
            createdAt: now + 2,
          },
          {
            id: 'msg-assistant-continuation',
            role: 'assistant',
            content: 'Everything passed. The remaining work is ready for review.',
            toolCalls: [],
            createdAt: now + 3,
          },
        ],
        usage: { inputTokens: 1200, outputTokens: 180 },
        createdAt: now,
        updatedAt: now + 3,
      },
    ],
  })
}

/** A prepared-worktree before/after trace for focused tool-card visual evidence. */
export function seedWorktreePreparationFixture(workspaceRoot: string): void {
  const projectId = 'e2e-worktree-preparation-project'
  const threadId = 'e2e-worktree-preparation-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Prepare a fresh worktree',
        status: 'idle',
        messages: [
          {
            id: 'msg-worktree-user',
            role: 'user',
            content: 'Check this fresh npm project and prepare its dependencies.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-worktree-preflight',
            role: 'assistant',
            content: 'This fresh checkout needs one bounded preparation run.',
            toolCalls: [
              {
                id: 'tc-preflight-worktree',
                name: 'preflight_worktree',
                args: { offline: false },
                status: 'done',
                result:
                  'Worktree preparation: absent\nProject: /workspace/customer-app\nPackage manager: npm@11.19.0\n- not ready — Dependencies: missing package.json: example\nRemediation: Run prepare_worktree once with this plan fingerprint.',
              },
            ],
            createdAt: now + 1,
          },
          {
            id: 'msg-worktree-prepare',
            role: 'assistant',
            content: 'The project dependencies are ready. No native setup was declared.',
            toolCalls: [
              {
                id: 'tc-prepare-worktree',
                name: 'prepare_worktree',
                args: { offline: false, planFingerprint: 'a'.repeat(64) },
                status: 'done',
                result:
                  'Worktree preparation: ready\nProject: /workspace/customer-app\nPackage manager: npm@11.19.0\n- ready — Node: found 24.20.0; no project version constraint\n- ready — Dependencies: declared direct dependencies present\nRemediation: No preparation needed. Readiness covers dependencies and declared checks, not build or test success.',
              },
            ],
            createdAt: now + 2,
          },
        ],
        createdAt: now,
        updatedAt: now + 2,
        model: 'claude-sonnet-4-6',
      },
    ],
  })
}

/**
 * Multi-segment tool-display fixture: a user bug report followed by several
 * assistant bubbles (text-after-tools splits), each with Reasoning + a tool
 * burst — the shape Cursor cloud agent turns take in Copse.
 *
 * The three tool-only segments carry no prose, so they are one presentation
 * *run* (one summary, three steps). The prose answer ends it, and the segment
 * after that answer is a plain per-message rollup — both presentations in one
 * thread. See src/shared/tools/tool-runs.ts.
 */
export function seedToolDisplayFixture(workspaceRoot: string): void {
  const projectId = 'e2e-tool-display-project'
  const threadId = 'e2e-tool-display-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Tool display test',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-flicker',
            role: 'user',
            content:
              'When I open settings the chat model select flickers away and takes a while to come back. Same for the usage graph buttons — they show the button with no text. If we need to delay, hide the whole button, not just the label.',
            toolCalls: [],
            createdAt: now,
          },
          {
            // Segment 1: search burst (empty body → Reasoning stays open).
            id: 'msg-assistant-search',
            role: 'assistant',
            content: '',
            reasoning: 'Searching for where settings model selects and usage buttons render.',
            toolSummary: 'Searched the settings UI',
            toolCalls: [
              {
                id: 'tc-search-1',
                name: 'search_code',
                args: { pattern: 'model-select|chatModel', path: 'src/renderer' },
                status: 'done',
                result: 'src/renderer/views/settings-dialog.ts:120',
              },
              {
                id: 'tc-search-2',
                name: 'search_code',
                args: { pattern: 'usage-graph|unpricedBtn', path: 'src/renderer' },
                status: 'done',
                result: 'src/renderer/views/usage-panel.ts:40',
              },
              {
                id: 'tc-search-3',
                name: 'find_files',
                args: { glob: '**/settings*.ts' },
                status: 'done',
                result: 'src/renderer/views/settings-dialog.ts',
              },
            ],
            createdAt: now + 1,
          },
          {
            // Segment 2: mixed reads with one failure — polished rollup + expand target.
            id: 'msg-assistant-reads',
            role: 'assistant',
            content: '',
            reasoning:
              'Reading key files to diagnose the settings flicker and missing button text.',
            toolSummary: 'Inspected the repo layout',
            toolCalls: [
              {
                id: 'tc-read-1',
                name: 'read_file',
                args: { path: 'src/renderer/views/settings-dialog.ts' },
                status: 'done',
                result: 'export function openSettings() { /* … */ }\n',
              },
              {
                id: 'tc-list-1',
                name: 'list_dir',
                args: { path: 'src/renderer/views' },
                status: 'done',
                result: 'f settings-dialog.ts\nf usage-panel.ts',
              },
              {
                id: 'tc-read-2',
                name: 'read_file',
                args: { path: 'missing.txt' },
                status: 'error',
                result: 'Error: ENOENT',
              },
            ],
            createdAt: now + 2,
          },
          {
            // Segment 3: dig into HTML/template + more reads.
            id: 'msg-assistant-html',
            role: 'assistant',
            content: '',
            reasoning:
              'Checking the settings HTML around the model selects and usage section loading patterns.',
            toolSummary: 'Read settings template paths',
            toolCalls: [
              {
                id: 'tc-grep-html',
                name: 'search_code',
                args: { pattern: 'syncZdrBtn|unpricedBtn', path: 'src/renderer' },
                status: 'done',
                result: 'src/renderer/views/usage-panel.ts:88',
              },
              {
                id: 'tc-read-html-1',
                name: 'read_file',
                args: { path: 'src/renderer/views/usage-panel.ts' },
                status: 'done',
                result: 'function syncZdrBtn() {}\n',
              },
              {
                id: 'tc-read-html-2',
                name: 'read_file',
                args: { path: 'src/renderer/styles/global/settings.css' },
                status: 'done',
                result: '.settings-model-select { opacity: 1; }\n',
              },
              {
                id: 'tc-read-html-3',
                name: 'read_file',
                args: { path: 'src/renderer/views/settings-dialog.ts' },
                status: 'done',
                result: 'async function refreshModelOptions() {}\n',
              },
            ],
            createdAt: now + 3,
          },
          {
            // Final answer segment (no tools) — outcome text after the trace.
            id: 'msg-assistant-answer',
            role: 'assistant',
            content:
              'The selects clear too early while key-status refresh is still in flight. Delay clearing options until data is ready, and hide the whole usage button row until `render()` finishes — not just the label.',
            reasoning: 'Planning a three-part fix for load ordering and placeholder chrome.',
            toolCalls: [],
            createdAt: now + 4,
          },
          {
            // A lone tool-bearing segment after the answer. Its prose ends the
            // run above, so this one stays a plain per-message rollup — the two
            // presentations sit in one thread and one screenshot.
            id: 'msg-assistant-verify',
            role: 'assistant',
            content: 'Re-ran the focused checks against the patched settings dialog.',
            toolSummary: 'Verified the settings fix',
            toolCalls: [
              {
                id: 'tc-verify-1',
                name: 'run_shell',
                args: { command: 'npm test -- settings-dialog' },
                status: 'done',
                result: 'ok 12 passed',
              },
              {
                id: 'tc-verify-2',
                name: 'run_shell',
                args: { command: 'npm run lint' },
                status: 'done',
                result: 'no problems',
              },
            ],
            createdAt: now + 5,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 5,
      },
    ],
  })
}

/** Failed advisor MCP response captured in the transcript as a JSON error envelope. */
export function seedAdvisorDenialFixture(workspaceRoot: string): void {
  const projectId = 'e2e-advisor-denial-project'
  const threadId = 'e2e-advisor-denial-thread'
  const now = Date.now()
  const denial = [
    'This action was rejected due to unacceptable risk.',
    'Reason: The advisor receives the full transcript and verified repository state, which may contain sensitive source or user data; the user authorized UI investigation, not exporting that payload to the advisor destination.',
    'Do not bypass this rejection through a workaround or indirect execution.',
    'Continue with a safer alternative, or carry out checks to prove that the action is authorized or low risk before trying again.',
    'Complete unaffected work without asking for confirmation. Report anything that remains blocked, clarify why it was blocked by auto-review, inform the user of the risk and ask for approval.',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Advisor review',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-advisor-denial',
            role: 'user',
            content: 'Please investigate the Process Manager controls and subprocess list.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-advisor-denial',
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-advisor-denial',
                name: 'mcp.copse.advisor',
                args: {
                  server: 'copse',
                  tool: 'advisor',
                  arguments: { question: 'What should I inspect?' },
                },
                status: 'error',
                result: JSON.stringify({ result: null, error: { message: denial } }, null, 2),
                resultFormat: 'markdown',
              },
            ],
            createdAt: now + 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
}

/** MCP and Copse-wrapped tool cards without internal server prefixes in their labels. */
export function seedMcpToolDisplayFixture(workspaceRoot: string): void {
  const projectId = 'e2e-mcp-tool-display-project'
  const threadId = 'e2e-mcp-tool-display-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'MCP tool labels',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-mcp-labels',
            role: 'user',
            content: 'Create an issue, inspect the issue list, and check the repository state.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-mcp-single',
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-mcp-create',
                name: 'mcp__github__create_issue',
                args: { title: 'Tool label polish' },
                status: 'done',
                result: 'Created issue #42',
              },
            ],
            createdAt: now + 1,
          },
          {
            id: 'msg-assistant-mcp-group',
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-mcp-list',
                name: 'mcp__github__list_issues',
                args: {},
                status: 'done',
                result: '#42 Tool label polish',
              },
              {
                id: 'tc-mcp-get',
                name: 'mcp__github__get_issue',
                args: { number: 42 },
                status: 'done',
                result: 'Tool label polish',
              },
            ],
            createdAt: now + 2,
          },
          {
            id: 'msg-assistant-copse-group',
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-copse-status',
                name: 'mcp__copse__git_status',
                title: 'mcp.copse.git_status',
                args: {},
                status: 'done',
                result: 'working tree clean',
              },
              {
                id: 'tc-copse-diff',
                name: 'mcp__copse__git_diff',
                title: 'mcp__copse__git_diff',
                args: {},
                status: 'done',
                result: 'no changes',
              },
              {
                id: 'tc-copse-shell',
                name: 'mcp.copse.run_shell',
                title: 'mcp.copse.run_shell',
                args: { command: 'cd /workspace && pnpm test' },
                status: 'done',
                result: 'Tests passed',
              },
              {
                id: 'tc-copse-read',
                name: 'mcp__copse__read_file',
                title: 'mcp.copse.read_file',
                args: { path: 'README.md' },
                status: 'done',
                result: '# Copse',
              },
              {
                id: 'tc-copse-error',
                name: 'mcp.copse.run_shell',
                title: 'mcp.copse.run_shell',
                args: {},
                status: 'error',
                result: 'Command failed: exit 1',
              },
            ],
            createdAt: now + 3,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 3,
      },
    ],
  })
}

/** Completed MCP calls whose provider supplied neither arguments nor result text. */
export function seedEmptyMcpToolFixture(workspaceRoot: string): void {
  const projectId = 'e2e-empty-mcp-tool-project'
  const threadId = 'e2e-empty-mcp-tool-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Empty MCP tool details',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-empty-mcp',
            role: 'user',
            content: 'Run the two provider checks.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-empty-mcp',
            role: 'assistant',
            content: 'Both provider checks completed without returning details.',
            toolCalls: [
              {
                id: 'tc-empty-mcp-ping',
                name: 'MCP: tool',
                args: {},
                status: 'done',
                result: '',
                resultFormat: 'markdown',
              },
              {
                id: 'tc-empty-mcp-refresh',
                name: 'MCP: tool',
                args: {},
                status: 'done',
                result: '',
                resultFormat: 'markdown',
              },
            ],
            createdAt: now + 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
}

/** Thread showing built-in browser tool cards (navigate/snapshot/screenshot/interact). */
export function seedBrowserToolsFixture(workspaceRoot: string): void {
  const projectId = 'e2e-browser-tools-project'
  const threadId = 'e2e-browser-tools-thread'
  const screenshot = readFileSync(
    join(workspaceRoot, 'tests/e2e/fixtures/inline-rollup-prototype.png'),
  )
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Browser tools test',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-browser',
            role: 'user',
            content: 'Open the local dev server and check the heading renders.',
            toolCalls: [],
            createdAt: Date.now(),
          },
          {
            id: 'msg-assistant-browser',
            role: 'assistant',
            content: 'Opened the page, read its accessibility snapshot, and captured a screenshot.',
            toolCalls: [
              {
                id: 'tc-browser-navigate',
                name: 'browser_navigate',
                args: { url: 'http://localhost:3000/' },
                status: 'done',
                result: 'Opened tab-1: Computer Use Demo\nhttp://localhost:3000/',
              },
              {
                id: 'tc-browser-snapshot',
                name: 'browser_snapshot',
                args: {},
                status: 'done',
                result:
                  'page: "Computer Use Demo"\nurl: http://localhost:3000/\n\n- heading "Welcome"\n- link "Docs" [ref=e1]\n- textbox "Search" [ref=e2]',
              },
              {
                id: 'tc-browser-screenshot',
                name: 'browser_screenshot',
                args: {},
                status: 'done',
                result:
                  'Captured a 1280×800 PNG of tab-1 — "Computer Use Demo".\n' +
                  'Source: http://localhost:3000/\n' +
                  'Capture handle (thread-scoped and short-lived): capture_11111111-1111-4111-8111-111111111111\n' +
                  'The screenshot is attached to this tool result.',
                images: [
                  {
                    dataUrl: `data:image/png;base64,${screenshot.toString('base64')}`,
                    name: 'browser-tab-1.png',
                    kind: 'screenshot',
                  },
                ],
              },
            ],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

export interface FooterBranchSeedIds {
  projectId: string
  matchThreadId: string
  mismatchThreadId: string
  currentBranch: string
  mismatchBranch: string
}

/**
 * Active blank thread plus two past threads to `@`-reference (#644). The picker
 * excludes the active thread and offers the other two.
 */
export function seedThreadReferenceFixture(workspaceRoot: string): {
  projectId: string
  activeThreadId: string
  refTitles: [string, string]
} {
  const projectId = 'e2e-thread-ref-project'
  const activeThreadId = 'e2e-thread-ref-active'
  const refTitles: [string, string] = ['Auth refactor plan', 'Docs cleanup']
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId,
    [`threads:${projectId}`]: [
      {
        id: activeThreadId,
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now + 2,
        updatedAt: now + 2,
      },
      {
        id: 'e2e-thread-ref-auth',
        title: refTitles[0],
        status: 'idle',
        messages: [
          {
            id: 'msg-ref-auth',
            role: 'user',
            content: 'How should we refactor the auth layer?',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now + 1,
        updatedAt: now + 1,
      },
      {
        id: 'e2e-thread-ref-docs',
        title: refTitles[1],
        status: 'idle',
        messages: [
          {
            id: 'msg-ref-docs',
            role: 'user',
            content: 'Clean up the README and docs index.',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
  return { projectId, activeThreadId, refTitles }
}

/** Two threads bound to different branches for footer branch / mismatch screenshots. */
export function seedFooterBranchFixture(workspaceRoot: string): FooterBranchSeedIds {
  const projectId = 'e2e-footer-branch-project'
  const matchThreadId = 'e2e-footer-branch-match'
  const mismatchThreadId = 'e2e-footer-branch-mismatch'
  const currentBranch = e2eGitBranch()
  const mismatchBranch = currentBranch === 'main' ? 'feature-branch' : 'main'
  const now = Date.now()

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: matchThreadId,
        title: 'Matching branch',
        status: 'idle',
        gitBranch: currentBranch,
        messages: [
          {
            id: 'msg-user-match',
            role: 'user',
            content: 'Thread on the checked-out branch.',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 1200, outputTokens: 400 },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: mismatchThreadId,
        title: 'Other branch',
        status: 'idle',
        gitBranch: mismatchBranch,
        messages: [
          {
            id: 'msg-user-mismatch',
            role: 'user',
            content: 'Thread started on a different branch.',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 800, outputTokens: 200 },
        createdAt: now,
        updatedAt: now,
      },
    ],
    activeThreadId: matchThreadId,
  })

  return {
    projectId,
    matchThreadId,
    mismatchThreadId,
    currentBranch,
    mismatchBranch,
  }
}

/** Blank new-thread composer for footer branch picker screenshots. */
export function seedFooterBranchPickerFixture(workspaceRoot: string): {
  projectId: string
  blankThreadId: string
  currentBranch: string
} {
  const projectId = 'e2e-footer-branch-picker-project'
  const blankThreadId = 'e2e-footer-branch-picker-blank'
  const currentBranch = e2eGitBranch()
  const now = Date.now()

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: blankThreadId,
        title: 'New Thread',
        status: 'idle',
        messages: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
    activeThreadId: blankThreadId,
  })

  return { projectId, blankThreadId, currentBranch }
}

/** Single thread bound to a branch that differs from HEAD (mismatch footer screenshot). */
export function seedFooterBranchMismatchFixture(workspaceRoot: string): FooterBranchSeedIds {
  const projectId = 'e2e-footer-branch-project'
  const matchThreadId = 'e2e-footer-branch-match'
  const mismatchThreadId = 'e2e-footer-branch-mismatch'
  const currentBranch = e2eGitBranch()
  const mismatchBranch = currentBranch === 'main' ? 'feature-branch' : 'main'
  const now = Date.now()

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: mismatchThreadId,
        title: 'Other branch',
        status: 'idle',
        gitBranch: mismatchBranch,
        messages: [
          {
            id: 'msg-user-mismatch',
            role: 'user',
            content: 'Thread started on a different branch.',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 800, outputTokens: 200 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })

  return {
    projectId,
    matchThreadId,
    mismatchThreadId,
    currentBranch,
    mismatchBranch,
  }
}

export function seedComposerBranchWarningFixture(workspaceRoot: string): {
  projectId: string
  threadId: string
  mismatchBranch: string
} {
  const projectId = 'e2e-composer-branch-warning-project'
  const threadId = 'e2e-composer-branch-warning-thread'
  const mismatchBranch = 'feature/thread-branch'
  const now = Date.now()

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Thread branch warning',
        status: 'idle',
        gitBranch: mismatchBranch,
        messages: [
          {
            id: 'msg-user-branch-warning',
            role: 'user',
            content: 'Continue this branch.',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
    activeThreadId: threadId,
  })

  return { projectId, threadId, mismatchBranch }
}

/**
 * One settled exchange so the composer docks at the pane bottom (#2489) —
 * `chat-layout.ts` centers `#input-bar` only for a thread with zero messages —
 * plus a saved multi-line `draftPrompt`, restored into the composer via the
 * real `syncComposerThread` path once the store hydrates after launch (the
 * same path a genuinely long draft takes on reopening a thread).
 */
export function seedComposerLongPromptFixture(
  workspaceRoot: string,
  draftPrompt: string,
): {
  projectId: string
  threadId: string
} {
  const projectId = 'e2e-composer-long-prompt-project'
  const threadId = 'e2e-composer-long-prompt-thread'
  const now = Date.now()

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Long prompt cap',
        status: 'idle',
        draftPrompt,
        messages: [
          {
            id: 'msg-user-long-prompt-seed',
            role: 'user',
            content: 'Hello',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-long-prompt-seed',
            role: 'assistant',
            content: 'Hi — what would you like to work on?',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
    activeThreadId: threadId,
  })

  return { projectId, threadId }
}

/** Table with glob paths in inline code + architecture list (Repo Core Files repro). */
export function seedMarkdownBoldGlobFixture(workspaceRoot: string): void {
  const projectId = 'e2e-markdown-bold-glob-project'
  const threadId = 'e2e-markdown-bold-glob-thread'
  const content = [
    '## Tests',
    '',
    '| Path | Role |',
    '| --- | --- |',
    '| **`src/**/*.test.ts`** | Unit tests (bundled by esbuild into `dist-test/`) |',
    '| **`tests/e2e/`** | WebdriverIO e2e tests (tool display, markdown rendering, etc.) |',
    '| **`tests/fixtures/`** | E2E test fixtures |',
    '',
    '## Key Supporting Files',
    '',
    '- **`README.md`** — Project overview, commands, layout',
    '- **`AGENTS.md`** — Detailed agent instructions: running headless, mock LLM, permission policy',
    '- **`vendor/`** — Bundled `gortex` binary (downloaded on `npm install`)',
    '',
    '## Architecture Notes',
    '',
    '- **No backend** — main process talks directly to LLM providers',
    '- **Persistence** via `electron-store` (JSON config under `~/Library/Application Support/copse-panel/` on macOS)',
    '- **LLM fallback**: `MockLLMProvider` when no API keys are set',
    '- **Shell permissions**: `src/main/services/permission-policy.ts` — macOS-only sandbox; other platforms use static analysis',
    '- **MCP host**: connects to MCP servers via `.cursor/mcp.json` or `~/.cursor/mcp.json`',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Repo core files overview',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-bold-glob',
            role: 'assistant',
            content,
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** PR-style draft table with narrow index/status columns and long branch names. */
export function seedMarkdownTableWrapFixture(workspaceRoot: string): void {
  const projectId = 'e2e-markdown-table-wrap-project'
  const threadId = 'e2e-markdown-table-wrap-thread'
  const content = [
    '### Draft (work in progress)',
    '',
    '| # | Title | Branch | Status |',
    '| --- | --- | --- | --- |',
    '| 296 | Screenshot validate: capture before/after tool-display grouping UI fix | `jkt/auto/queued-message-screenshot-eval-b2d1` | DRAFT |',
    '| 294 | Fix markdown table column wrapping in chat messages | `jkt/auto/markdown-table-wrapping-8760` | DRAFT |',
    '| 293 | Queued message composer badge polish | `jkt/auto/queued-message-badge` | DRAFT |',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Open draft PRs',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-table-wrap',
            role: 'assistant',
            content,
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/** 3-column table whose first column is a lone code span (e.g. a test name).
 * Regression for the first column shattering one character per line. */
export function seedMarkdownTableCodeFirstColumnFixture(workspaceRoot: string): void {
  const projectId = 'e2e-markdown-table-code-first-project'
  const threadId = 'e2e-markdown-table-code-first-thread'
  const content = [
    '### Remaining failures:',
    '',
    '| Test | Status | Reason |',
    '| --- | --- | --- |',
    '| `terminateProcessTree` | ❌ | Environment issue (process tree killing does not work in this test environment) |',
    '| `renderMarkdown` | ❌ | 3 subtests fail — the heading-level assertions in `renderer.test.ts` |',
    '| `sanitizeRenderedMarkdown` | ❌ | 1 subtest fails — the "is a no-op" test expects `<h2>` tags to survive sanitization |',
  ].join('\n')
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Remaining failures',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-table-code-first',
            role: 'assistant',
            content,
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/**
 * Two assistant turns on different primary-chat models. Labels must appear on
 * both bubbles (hidden when a thread stays on one model). Visual eval for
 * per-message model provenance in the transcript.
 */
export function seedMultiModelChatFixture(workspaceRoot: string): void {
  const projectId = 'e2e-multi-model-chat-project'
  const threadId = 'e2e-multi-model-chat-thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Multi-model chat',
        status: 'idle',
        model: 'lmstudio:qwen/qwen3.6-35b-a3b',
        messages: [
          {
            id: 'msg-user-1',
            role: 'user',
            content: 'Summarize the permission policy.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-1',
            role: 'assistant',
            content:
              'The shell permission gate auto-runs sandbox-contained commands on macOS and prompts for hard-external work.',
            model: 'claude-sonnet-4-6',
            toolCalls: [],
            createdAt: now + 1,
          },
          {
            id: 'msg-user-2',
            role: 'user',
            content: 'Now explain it more briefly.',
            toolCalls: [],
            createdAt: now + 2,
          },
          {
            id: 'msg-assistant-2',
            role: 'assistant',
            content: 'Sandbox-safe commands auto-run; anything that reaches outside prompts first.',
            model: 'lmstudio:qwen/qwen3.6-35b-a3b',
            toolCalls: [],
            createdAt: now + 3,
          },
          {
            id: 'msg-user-3',
            role: 'user',
            content: 'And one more clarification?',
            toolCalls: [],
            createdAt: now + 4,
          },
          {
            id: 'msg-assistant-3',
            role: 'assistant',
            content: 'Same model again — this continuation should not get another model label.',
            model: 'lmstudio:qwen/qwen3.6-35b-a3b',
            toolCalls: [],
            createdAt: now + 5,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 5,
      },
    ],
  })
}

/**
 * C2 held-queue fixture: an idle thread with a **held** hook-originated pending
 * message (`autoDispatch: false`, decisions 5 & 16). The held state has no live
 * producer yet (async function hooks that emit `queueMessage` land in later
 * phases), so we seed the persisted queue shape directly — `pendingMessages`
 * round-trips through `meta.json` — to exercise the renderer's held badge +
 * Release affordance for a visual eval.
 */
export function seedHeldQueueFixture(workspaceRoot: string): void {
  const projectId = 'e2e-held-queue-project'
  const threadId = 'e2e-held-queue-thread'
  const heldMessageId = 'msg-held-hook'
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Held hook message',
        status: 'idle',
        currentEpoch: 'epoch-current',
        messages: [
          {
            id: 'msg-user-open',
            role: 'user',
            content: 'Refactor the auth module.',
            toolCalls: [],
            createdAt: Date.now(),
          },
          {
            id: 'msg-assistant-reply',
            role: 'assistant',
            content: 'Done — the auth module is refactored.',
            toolCalls: [],
            createdAt: Date.now(),
          },
          {
            id: heldMessageId,
            role: 'user',
            content: 'You still have open todos — finish them before stopping.',
            toolCalls: [],
            createdAt: Date.now(),
          },
        ],
        pendingMessages: [
          {
            messageId: heldMessageId,
            payload: { content: 'You still have open todos — finish them before stopping.' },
            createdAt: Date.now(),
            origin: { kind: 'hook', hookId: 'todo-closeout', event: 'stop' },
            epoch: 'epoch-stale',
            autoDispatch: false,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
  })
}

/**
 * Sidebar threads with open + merged GitHub PRs for the thread PR-status chip
 * eval. Relies on `COPSE_PANEL_MOCK_GH=1` fixtures (#42 open, #99 merged).
 */
export function seedThreadPrStatusFixture(workspaceRoot: string): {
  openThreadTitle: string
  mergedThreadTitle: string
  plainThreadTitle: string
  failingThreadTitle: string
} {
  const projectId = 'e2e-thread-pr-status-project'
  const openThreadTitle = 'Open PR thread'
  const mergedThreadTitle = 'Merged PR thread'
  const plainThreadTitle = 'No PR thread'
  const failingThreadTitle = 'Failing CI thread'
  const failingPrUrl = 'https://github.com/copse-dev/copse-panel/pull/88'
  const openPrUrl = 'https://github.com/copse-dev/copse-panel/pull/42'
  const mergedPrUrl = 'https://github.com/copse-dev/copse-panel/pull/99'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: 'e2e-pr-open-thread',
    [`threads:${projectId}`]: [
      {
        id: 'e2e-pr-conflict-thread',
        title: 'Conflicting PR thread',
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-conflict-pr',
            role: 'assistant',
            content: 'Review https://github.com/copse-dev/copse-panel/pull/100.',
            createdAt: now - 4000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 4000,
        updatedAt: now - 4000,
      },
      {
        id: 'e2e-pr-open-thread',
        title: openThreadTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-open-pr',
            role: 'assistant',
            content: `Opened [PR #42](${openPrUrl}) for review.`,
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'e2e-open-agent',
          prUrl: openPrUrl,
          repo: 'copse-dev/copse-panel',
          createdAt: now,
        },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'e2e-pr-merged-thread',
        title: mergedThreadTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-merged-pr',
            role: 'assistant',
            content: `Landed [PR #99](${mergedPrUrl}).`,
            createdAt: now - 1000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'e2e-merged-agent',
          prUrl: mergedPrUrl,
          repo: 'copse-dev/copse-panel',
          createdAt: now - 1000,
        },
        createdAt: now - 1000,
        updatedAt: now - 1000,
      },
      {
        id: 'e2e-pr-plain-thread',
        title: plainThreadTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-user-plain',
            role: 'user',
            content: 'No pull request here.',
            createdAt: now - 2000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 2000,
        updatedAt: now - 2000,
      },
      {
        id: 'e2e-pr-failing-thread',
        title: failingThreadTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-assistant-failing-pr',
            role: 'assistant',
            content: `Opened [PR #88](${failingPrUrl}); checks are red.`,
            createdAt: now - 3000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        remoteAgentLink: {
          provider: 'cursor',
          agentId: 'e2e-failing-agent',
          prUrl: failingPrUrl,
          repo: 'copse-dev/copse-panel',
          createdAt: now - 3000,
        },
        createdAt: now - 3000,
        updatedAt: now - 3000,
      },
    ],
  })
  return { openThreadTitle, mergedThreadTitle, plainThreadTitle, failingThreadTitle }
}

/**
 * Two idle threads for the running-status sidebar eval. A live mock turn flips
 * the selected thread to `running` — persisted `running` is cleared on load by
 * `resumePendingQueues`.
 */
export function seedThreadRunningStatusFixture(workspaceRoot: string): {
  runningThreadTitle: string
  idleThreadTitle: string
} {
  const projectId = 'e2e-thread-running-status-project'
  const runningThreadTitle = 'Agent working'
  const idleThreadTitle = 'Idle thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: 'e2e-running-thread',
    [`threads:${projectId}`]: [
      {
        id: 'e2e-running-thread',
        title: runningThreadTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-user-run',
            role: 'user',
            content: 'Keep working on the refactor.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-run',
            role: 'assistant',
            content: 'Working on it…',
            toolCalls: [],
            createdAt: now + 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 1,
      },
      {
        id: 'e2e-idle-thread',
        title: idleThreadTitle,
        status: 'idle',
        unreadAt: now - 500,
        messages: [
          {
            id: 'msg-user-idle',
            role: 'user',
            content: 'Earlier finished turn.',
            toolCalls: [],
            createdAt: now - 1000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 1000,
        updatedAt: now - 1000,
      },
    ],
  })
  writeSettings({ model: 'claude-sonnet-4-6' })
  return { runningThreadTitle, idleThreadTitle }
}

/** Two named threads for sidebar rename / archive e2e. */
export function seedThreadRenameArchiveFixture(workspaceRoot: string): {
  projectId: string
  keepTitle: string
  archiveTitle: string
} {
  const projectId = 'e2e-thread-rename-archive-project'
  const keepTitle = 'Keep this thread'
  const archiveTitle = 'Archive this thread'
  const now = Date.now()
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: 'e2e-keep-thread',
    [`threads:${projectId}`]: [
      {
        id: 'e2e-keep-thread',
        title: keepTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-keep',
            role: 'user',
            content: 'Stay visible.',
            toolCalls: [],
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'e2e-archive-thread',
        title: archiveTitle,
        status: 'idle',
        messages: [
          {
            id: 'msg-archive',
            role: 'user',
            content: 'Soft-hide me.',
            toolCalls: [],
            createdAt: now - 1000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now - 1000,
        updatedAt: now - 1000,
      },
    ],
  })
  writeSettings({ model: 'claude-sonnet-4-6' })
  return { projectId, keepTitle, archiveTitle }
}

/**
 * Thread-forking + resend visual eval. Seeds one idle thread holding two settled
 * exchanges, so the transcript shows a prompt that is *not* the latest (Fork
 * from here only) alongside the latest one (Fork from here + Resend).
 */
export function seedForkResendFixture(
  workspaceRoot: string,
  latestPrompt = 'Now make it fall back to the dashboard.',
): {
  projectId: string
  threadId: string
  title: string
} {
  const projectId = 'e2e-fork-resend-project'
  const threadId = 'e2e-fork-resend-thread'
  const title = 'Fork and resend'
  const now = Date.now()
  removeProjectStoreOnRelaunch(projectId)
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title,
        status: 'idle',
        messages: [
          {
            id: 'msg-fork-user-first',
            role: 'user',
            content: 'Where does the login redirect get decided?',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-fork-assistant-first',
            role: 'assistant',
            content: 'It is decided in `src/auth/redirect.ts`, in `resolveRedirect()`.',
            toolCalls: [],
            createdAt: now + 1,
          },
          {
            id: 'msg-fork-user-latest',
            role: 'user',
            content: latestPrompt,
            toolCalls: [],
            createdAt: now + 2,
          },
          {
            id: 'msg-fork-assistant-latest',
            role: 'assistant',
            content: 'Done — the fallback now points at `/dashboard`.',
            toolCalls: [],
            createdAt: now + 3,
          },
        ],
        usage: { inputTokens: 1200, outputTokens: 400 },
        createdAt: now,
        updatedAt: now + 3,
      },
    ],
  })
  writeSettings({ model: 'claude-sonnet-4-6' })
  return { projectId, threadId, title }
}

/**
 * Thread whose last turn ends in a model-proposed thread (`propose_thread`)
 * awaiting an answer. The card is built from the tool call's own arguments, so
 * seeding the call is all it takes to reach the standing-offer state.
 */
export function seedThreadProposalFixture(workspaceRoot: string): {
  projectId: string
  threadId: string
} {
  const projectId = 'e2e-thread-proposal-project'
  const threadId = 'e2e-thread-proposal-thread'
  const now = Date.now()
  const proposal = {
    title: 'Retire the legacy settings parser',
    summary:
      'Replace the hand-rolled parsing in the settings store with a Zod schema, so a malformed config fails loudly on load instead of silently reading as defaults.',
    rationale: 'It touches every settings call site, so it should not ride along with this fix.',
    prompt: [
      'Replace the hand-rolled parsing in src/main/services/storage/settings.ts with a Zod schema.',
      '',
      'Decode on read and fail closed on a malformed file rather than falling back to defaults,',
      'keep the existing exported types, and add a unit test for a corrupt config.',
    ].join('\n'),
    files: ['src/main/services/storage/settings.ts', 'src/shared/types/state.ts'],
  }
  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Config loader guard',
        status: 'idle',
        messages: [
          {
            id: 'msg-user-thread-proposal',
            role: 'user',
            content: 'The config loader blows up on an empty file — add a guard and a test.',
            toolCalls: [],
            createdAt: now,
          },
          {
            id: 'msg-assistant-thread-proposal',
            role: 'assistant',
            content: 'Fixed, and the regression test covers it.',
            toolCalls: [
              {
                id: 'e2e-proposal-call',
                name: 'propose_thread',
                args: proposal,
                status: 'done',
                result: 'Offered to the user.',
              },
            ],
            createdAt: now + 1,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now + 1,
      },
    ],
  })
  return { projectId, threadId }
}

/**
 * Assistant turn with an explicitly published before/after capture. The image
 * bytes travel through the real thread explode path so the spec exercises the
 * same content-addressed evidence blobs as a live `present_visual_evidence`
 * call, rather than a renderer-only test flag.
 */
export function seedVisualEvidenceFixture(workspaceRoot: string): void {
  const projectId = 'e2e-visual-evidence-project'
  const threadId = 'e2e-visual-evidence-thread'
  const createdAt = Date.UTC(2026, 8, 22, 11, 30)
  const screenshotDataUrl = (name: string): string =>
    `data:image/png;base64,${readFileSync(join(workspaceRoot, 'tests/e2e/screenshots', name)).toString('base64')}`
  const source = {
    kind: 'browser' as const,
    viewId: 'projects-ordering-demo',
    title: 'Project ordering regression',
    url: 'https://copse.local/projects',
  }

  mkdirSync(USER_DATA, { recursive: true })
  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'workspace' }],
    activeProjectId: projectId,
    activeThreadId: threadId,
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Project reorder visual proof',
        status: 'idle',
        messages: [
          {
            id: 'visual-evidence-user',
            role: 'user',
            content: 'Dragging a project leaves it in the old position. Can you fix and verify it?',
            toolCalls: [],
            createdAt,
          },
          {
            id: 'visual-evidence-assistant',
            role: 'assistant',
            content:
              'Fixed the reorder path. The capture below shows Gamma moving above Alpha while the active thread remains selected.',
            toolCalls: [
              {
                id: 'visual-evidence-tool-call',
                name: 'present_visual_evidence',
                args: {
                  caption: 'Project order updates immediately after the drag',
                  captures: [
                    { handle: 'expired-before', label: 'Before' },
                    { handle: 'expired-after', label: 'After' },
                  ],
                },
                status: 'done',
                result: 'Published a before/after visual evidence card.',
              },
            ],
            visualEvidence: [
              {
                id: 'visual-evidence-comparison',
                toolCallId: 'visual-evidence-tool-call',
                kind: 'comparison',
                caption: 'Project order updates immediately after the drag',
                createdAt: createdAt + 4_000,
                assets: [
                  {
                    id: 'visual-evidence-before',
                    label: 'Before',
                    mimeType: 'image/png',
                    width: 480,
                    height: 1520,
                    capturedAt: createdAt + 1_000,
                    dataUrl: screenshotDataUrl('projects-drag-before.png'),
                    source,
                  },
                  {
                    id: 'visual-evidence-after',
                    label: 'After',
                    mimeType: 'image/png',
                    width: 480,
                    height: 1520,
                    capturedAt: createdAt + 3_000,
                    dataUrl: screenshotDataUrl('projects-drag-after.png'),
                    source,
                  },
                ],
              },
            ],
            createdAt: createdAt + 5_000,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt,
        updatedAt: createdAt + 5_000,
      },
    ],
  })
  seedE2eViewport({ width: 1280, height: 800 }, { theme: 'dark' })
}

/** Isolated Apple Development profile with retained operation history for visual evaluation. */
export function seedAppleDevelopmentFixture(workspaceRoot: string): void {
  const projectId = 'e2e-apple-development-project'
  const threadId = 'e2e-apple-development-thread'
  const createdAt = Date.UTC(2026, 8, 9, 9, 30)
  const selection = {
    candidateId: 'ios/DemoApp.xcworkspace',
    schemeId: 'DemoApp',
    configuration: 'Debug',
    destinationId: 'platform=iOS Simulator,id=E2E-IP17-PRO',
    revision: 1,
  }
  const operation = (
    id: string,
    action: 'build' | 'test' | 'run',
    status: 'succeeded' | 'failed' | 'cancelled',
    offset: number,
    outcome: Record<string, unknown>,
  ): {
    operation: {
      id: string
      action: typeof action
      status: typeof status
      target: typeof selection
      createdAt: number
      updatedAt: number
      outcome: Record<string, unknown>
    }
    logs: string
    requestId: string
    payloadHash: string
  } => ({
    operation: {
      id,
      action,
      status,
      target: selection,
      createdAt: createdAt + offset,
      updatedAt: createdAt + offset + 1_000,
      outcome: {
        operationId: id,
        status,
        exitCode: status === 'succeeded' ? 0 : status === 'failed' ? 65 : null,
        diagnostics: [],
        testSummary: null,
        logArtifactId: `apple-log:${id}`,
        outputTruncated: false,
        ...outcome,
      },
    },
    logs: '',
    requestId: `request-${id}`,
    payloadHash: `fixture-${id}`,
  })

  writeSeedConfig({
    projects: [{ id: projectId, path: workspaceRoot, name: 'DemoApp' }],
    activeProjectId: projectId,
    expandedProjectId: projectId,
    activeThreadId: threadId,
    pluginDisabled: pluginDisabledSeed(['copse.apple-development']),
    pluginMigration: { appleDevelopmentEnablement: true },
    plugin: {
      copse: {
        'apple-development': {
          state: {
            version: 1,
            projects: {
              [projectId]: {
                enrolled: true,
                threads: {
                  [threadId]: {
                    selection,
                    operations: [
                      operation('build-demo', 'build', 'succeeded', 1_000, {}),
                      operation('test-demo', 'test', 'failed', 3_000, {
                        reason:
                          "DemoAppTests/BrowserTests.swift:42:13: error: XCTAssertEqual failed: ('duck') is not equal to ('go').",
                        testSummary: { passed: 42, failed: 1, skipped: 2 },
                      }),
                      operation('run-demo', 'run', 'cancelled', 2_000, {
                        reason: 'Cancelled while waiting for the selected Simulator.',
                      }),
                    ],
                  },
                },
              },
            },
          },
        },
      },
    },
    [`threads:${projectId}`]: [
      {
        id: threadId,
        title: 'Apple Development demo',
        status: 'idle',
        messages: [
          {
            id: 'apple-demo-user',
            role: 'user',
            content: 'Build and test DemoApp on the selected iPhone Simulator.',
            toolCalls: [],
            createdAt,
          },
          {
            id: 'apple-demo-assistant',
            role: 'assistant',
            content: 'The panel shows the latest Apple Development operation for this thread.',
            toolCalls: [],
            createdAt: createdAt + 1,
          },
        ],
        todos: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt,
        updatedAt: createdAt + 4_000,
      },
    ],
  })
  seedE2eViewport({ width: 1280, height: 800 }, { theme: 'dark' })
}

/** A real visible transcript for tests that exercise intermediate markdown DOM. */
export function seedStreamingMarkdownFixture(workspaceRoot: string): void {
  seedEmptyProject(workspaceRoot, 'e2e-streaming-markdown', { subagentsEnabled: false })
  const now = Date.now()
  writeSeedConfig({
    projects: [{ id: 'e2e-streaming-markdown', path: workspaceRoot, name: 'workspace' }],
    activeProjectId: 'e2e-streaming-markdown',
    expandedProjectId: 'e2e-streaming-markdown',
    activeThreadId: 'streaming-markdown-thread',
    'threads:e2e-streaming-markdown': [
      {
        id: 'streaming-markdown-thread',
        title: 'Streaming markdown',
        status: 'idle',
        messages: [
          {
            id: 'streaming-markdown-message',
            role: 'assistant',
            content: 'Intro paragraph.',
            createdAt: now,
          },
        ],
        usage: { inputTokens: 0, outputTokens: 0 },
        createdAt: now,
        updatedAt: now,
      },
    ],
  })
}
