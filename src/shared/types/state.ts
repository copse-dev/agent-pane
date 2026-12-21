import type { Thread } from './thread.ts'
import type { LayoutState } from './layout.ts'
import type { ProjectWorktreeMode } from './worktree.ts'
import { memberOf } from '@shared/member-of.ts'

export type PanelTab = 'file' | 'diff'
export type RightPanelMode =
  | 'explorer'
  | 'context'
  | 'side-chat'
  | 'terminal'
  | 'changes'
  | 'browser'
  | 'prs'
  | 'memories'
  | 'roadmap'
  | 'vnc'
// Where the right panel sits relative to chat. `auto` keeps the legacy behaviour
// (vertical/side, auto-stacking on tall portrait windows); `side` and `bottom`
// pin the panel so users can force a readable terminal on any screen.
export type RightPanelPosition = 'auto' | 'side' | 'bottom'
export const RIGHT_PANEL_POSITIONS: readonly RightPanelPosition[] = ['auto', 'side', 'bottom']
export const isRightPanelPosition = memberOf(RIGHT_PANEL_POSITIONS)
// How the sidebar orders the threads inside each project. `activity` is the store's
// own order (last prompted, then created); the others re-sort it at render time.
export type ThreadSortMode = 'activity' | 'created' | 'title' | 'action'
export const THREAD_SORT_MODES: readonly ThreadSortMode[] = [
  'activity',
  'created',
  'title',
  'action',
]
export const isThreadSortMode = memberOf(THREAD_SORT_MODES)
// How the sidebar lays threads out: under their projects (the tree), in
// Needs you / Working / Recent sections across projects, or as one flat list.
export type ThreadGroupMode = 'project' | 'status' | 'none'
export const THREAD_GROUP_MODES: readonly ThreadGroupMode[] = ['project', 'status', 'none']
export const isThreadGroupMode = memberOf(THREAD_GROUP_MODES)
export type Theme = 'light' | 'dark'
// What the user picked in Settings. `system` follows the OS colour scheme and
// resolves to a concrete `Theme` at runtime; `light`/`dark` pin it. The store
// keeps both: `themePreference` (this) and `theme` (the resolved value panes read).
export type ThemePreference = 'system' | Theme
export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'light', 'dark']
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'dark'
export const isThemePreference = memberOf(THEME_PREFERENCES)

export interface OpenFile {
  path: string
  content: string
  language: string
  /** When set, the viewer scrolls to and positions the caret at this location. */
  reveal?: { line: number; column?: number }
}

export interface ActiveDiff {
  path: string
  before: string
  after: string
  language: string
}

export interface Project {
  id: string
  path: string
  name: string
  /** SSH workspace host id (`sshWorkspaceHosts[].id`) when this project is remote. */
  sshHost?: string
  /**
   * Set when opening the project's folder failed (moved / unmounted / wedged
   * main process). The entry is *quarantined*, not deleted — its threads stay on
   * disk under `~/.copse/workspace/<id>/` and the sidebar offers to relocate it —
   * so a transient failure never silently discards a project and its history
   * (issue #997). Cleared once the folder opens successfully again.
   */
  missing?: boolean
  /** Per-thread checkout policy. Defaults to `never` until rollout is complete. */
  worktreeMode?: ProjectWorktreeMode
  /**
   * Sidebar group this project sits under (`AppState.projectGroups[].id`), set by
   * dragging it onto a group (issue #1685). Unset — or naming a group that no
   * longer exists — means the project renders at the top level.
   */
  groupId?: string
}

/**
 * A user-created folder in the projects sidebar. Groups carry no member list:
 * membership is `Project.groupId` and ordering comes from the `projects` array,
 * so a drag never has to keep two orders in agreement (see
 * `src/renderer/controller/project-tree.ts`).
 */
export interface ProjectGroup {
  id: string
  name: string
  /** Sidebar folded state. Persisted, so a tidied sidebar stays tidy across launches. */
  collapsed?: boolean
}

// Owned by the thread store, which discovers orphaned project directories;
// re-exported so `@shared/types` consumers are unchanged.
export type { OrphanProjectStore } from '@copse/thread-store/thread-types.ts'

/**
 * A thread carried across a project switch because its agent run is still
 * live. `state.threads` always belongs to the active project, so without this
 * a switch dropped the running thread from the store entirely: every chunk
 * mutation silently no-opped and `message_done` persistence found nothing to
 * write (#1841). Held here, the same store helpers keep applying chunks and
 * the transcript keeps persisting; activating the owning project adopts the
 * thread back into `threads`.
 */
export interface BackgroundThread {
  /** The project the thread belongs to — by construction not the active one. */
  projectId: string
  thread: Thread
}

export interface AppState {
  workspaceRoot: string | null
  /** Sidebar order. Reordered by dragging a project row (issue #1685). */
  projects: Project[]
  /** User-created sidebar groups; ordering rules live in `project-tree.ts`. */
  projectGroups: ProjectGroup[]
  activeProjectId: string | null
  /** Sidebar expand state; may lead activeProjectId while a workspace switch is in flight. */
  expandedProjectId: string | null
  threads: Thread[]
  /** Threads with live runs whose project is not active (see {@link BackgroundThread}). */
  backgroundThreads: BackgroundThread[]
  activeThreadId: string | null
  /** Session-only submission ownership before dispatch; never restored from disk. */
  pendingSubmissionThreadIds: readonly string[]
  /** IDs only. The composer owns unsent attachments for this session. */
  attachmentDraftThreadIds: readonly string[]
  panelTab: PanelTab
  openFile: OpenFile | null
  activeDiff: ActiveDiff | null
  stagedDiffs: StagedDiffEntry[] // multi-file queue (see spec 10)
  filesPaneOpen: boolean // right pane (explorer + file viewer) visibility
  rightPanelMode: RightPanelMode // explorer tree vs terminal column in right pane
  // A second pane stacked under `rightPanelMode` in the same panel (e.g. Review
  // over Browser), or null for a single pane. Never equal to `rightPanelMode`,
  // and only ever a mode `canSplitRightPanel` accepts.
  rightPanelSplitMode: RightPanelMode | null
  // The open pane fills the window over chat. Session-only (never persisted):
  // a window that reopened with chat already covered would read as broken.
  rightPanelMaximized: boolean
  // The projects sidebar on the left is showing. Session-only, like
  // rightPanelMaximized: a window that reopened with its thread list hidden
  // would read as broken.
  projectsPaneOpen: boolean
  layout: LayoutState
  theme: Theme // Resolved effective theme (never `system`); what panes render.
  themePreference: ThemePreference // The user's choice; `system` tracks the OS.
  fontSize: number // 12–20, applied to Monaco + xterm (then multiplied by uiScale)
  animateAgentAvatars: boolean // Animate the active remote or named agent identity in chat.
  conciseThreadsEnabled: boolean // On by default: capable models show only work output (views/concise-thread.ts).
  uiScale: number // 0.75–1.5 interface scale; drives CSS --ui-scale tokens
  autoPortraitRightPanel: boolean // Auto-stack the right panel below chat on portrait windows.
  rightPanelPosition: RightPanelPosition // Where the right panel (explorer/terminal/etc.) lives.
  /** Session-only sidebar filter and default project for new threads; null means all projects. */
  sidebarProjectFilterId: string | null
  sidebarThreadSort: ThreadSortMode // How the sidebar orders each project's threads.
  sidebarThreadSortReverse: boolean // Flip that order (oldest or Z–A first).
  sidebarThreadGroup: ThreadGroupMode // Whether the sidebar groups threads by project, by status, or not at all.
  openLinksInBuiltInBrowser: boolean // Clicked http(s) links open in the in-app browser vs the system browser.
  developerMode: boolean // Reveals advanced diagnostics and the native Developer Tools menu item.
  settings?: { model: string }
}

export interface StagedDiffEntry {
  path: string
  language: string
}
