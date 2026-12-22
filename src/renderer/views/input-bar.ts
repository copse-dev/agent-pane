import { watchSessionThreadDrafts } from '@shared/store/thread-helpers.ts'
import {
  onThreadPlacementsChange,
  placementLabels,
  refreshThreadPlacements,
  threadPlacementOf,
} from './thread-machine-placement.ts'
import { mountClientActionOffers, type OfferedClientAction } from './client-action-offers.ts'
import { lastExchange } from './last-exchange.ts'
import { mountThreadPlanControl } from './thread-plan-dialog.ts'
import { el, clear } from '../dom/helpers.ts'
import { ipcErrorMessage } from '../ipc-error-message.ts'
import { outlineIcon } from '../dom/outline-icon.ts'
import { closeIcon } from '../dom/icons.ts'
import { attachmentIcon } from '../dom/attachment-icons.ts'
import { showContextMenu } from '../dom/context-menu.ts'
import { setTooltip } from '../dom/tooltip.ts'
import { formatMarkdownQuote } from '../dom/markdown-quote.ts'
import { attachImageExpand } from '../attachments/image-expand.ts'
import { attachTextExpand } from '../attachments/text-expand.ts'
import { attachVideoExpand } from '../attachments/video-expand.ts'
import { IMAGE_DETAILS, type ImageDetail } from '@copse/llm/wire-types.ts'
import { sameItems, type AppStore } from '@shared/store/store.ts'
import {
  beginThreadSubmission,
  endThreadSubmission,
  isThreadSubmitting,
} from '@shared/store/pending-submissions.ts'
import type { ApiClient } from '../../preload/api.d.ts'
import {
  addMessage,
  setThreadWorkingBrief,
  bindThreadGitBranchIfUnset,
  recordThreadVideos,
  recordThreadArchives,
  applyPreparedThreadCheckout,
  createThread,
  getThreadById,
  getActiveThread,
  setThreadDraftPrompt,
  setThreadTitle,
} from '@shared/store/thread-helpers.ts'
import {
  dispatchAgentRun,
  enqueueUserMessage,
  sendQueuedMessageNow,
  startHumanTurnTree,
} from '../controller/message-queue.ts'
import { sendCodeBlockRunResult } from '../controller/code-block-runs.ts'
import { createFollowUpThread } from '../controller/follow-up-thread.ts'
import { nextWorkingBrief } from '@copse/agent/working-brief.ts'
import {
  buildTextWithAttachments,
  isTextBlockAttachment,
  type ArchiveRefAttachment,
  type ThreadRefAttachment,
  type VideoRefAttachment,
} from '@copse/agent/build-text-with-attachments.ts'
import { createChatComposer } from './chat-composer.ts'
import { mountRemoteComposer, type ChatTransport } from './remote-composer.ts'
import {
  registerPromptAttachments,
  type PromptArchiveAttachment,
  type PromptVideoAttachment,
} from '../attachments/prompt-attachments.ts'
import {
  bindFileDropTarget,
  attachFiles,
  UNSUPPORTED_IMAGE_MESSAGE,
} from '../attachments/handle-file-drop.ts'
import {
  initMentionPicker,
  relativeDate,
  shellIcon,
  type AttachedShellRef,
  type AttachedThreadRef,
} from './mention-picker.ts'
import { initSkillPicker } from './skill-picker.ts'
import { mountFooterIndexStatus } from './footer-index-status.ts'
import { mergeInvocables, resolveInvocation } from '@shared/invocation/parse-invocation.ts'
import { buildSkillUserText } from '@shared/skills/build-skill-user-content.ts'
import type { ContextBreakdown, Thread, TranscriptAttachment, UserContent } from '@shared/types'
import type { ThreadClassifierUse } from '@shared/usage/classifier-use.ts'
import type { AgentRunPayload, SkillSummary } from '@shared/types/skills.ts'
import type { AgentSummary } from '@shared/types/agents.ts'
import { mountFooterModelPicker } from './footer-model-picker.ts'
import { mountModelPicker, type ModelPicker } from './model-picker.ts'
import { mountFooterBranchStatus } from './footer-branch-status.ts'
import { createContextWheel } from './context-wheel.ts'
import { bindFooterCompactLayout } from './footer-compact.ts'
import { mountFooterOverflow } from './footer-overflow.ts'
import {
  downloadThreadArchive,
  downloadThreadJsonl,
  threadExportBaseName,
  threadHasExportableContent,
} from '../export-thread.ts'
import { buildShareTraceIssueUrl } from '@shared/github/share-trace-issue.ts'
import { buildDebugTracePrompt, debugTraceThreadTitle } from '@shared/threads/debug-trace-prompt.ts'
import { formatFooterUsageDetail, resolveFooterUsage } from '@shared/usage/footer-usage-summary.ts'
import {
  buildFooterUsageTooltip,
  type FooterUsageTooltipModel,
} from '@shared/usage/footer-usage-tooltip.ts'
import { type ModelPricingMap } from '@copse/llm/model-pricing.ts'
import {
  DEFAULT_APP_CHAT_MODEL,
  FALLBACK_APP_CHAT_MODEL,
  isBestValueChatModel,
} from '@shared/lm-studio-defaults.ts'
import { isDynamicModel, MATCH_PROMPT_MODEL_SELECTOR } from '@copse/llm/dynamic-model.ts'
import { mountFollowUpSuggestions } from './follow-up-suggestions.ts'
import { mountNextStepHint } from './next-step-hint.ts'
import {
  threadGitBranchMismatch,
  threadGitBranchMismatchMessage,
} from '@shared/git/thread-branch.ts'
import { syncThreadGitBranchIfChanged } from '@shared/git/sync-thread-branch.ts'
import { showErrorToast, showToast } from './toast.ts'
import { isUnrenderableImageMime } from '@shared/fs/image-path.ts'
import { type VideoAttachmentRef } from '@shared/video/video-media.ts'
import { type ArchiveAttachmentRef } from '@shared/archive/archive-media.ts'
import { formatByteSize } from '@shared/file-bytes.ts'
import { createComposerDraftAutosave } from './composer-draft-autosave.ts'
import { mountPanelModeControls } from './panel-mode-controls.ts'
import type { ThreadWorktreeChoice } from '@shared/types/worktree.ts'
import { mountGuardedYoloControl } from './guarded-yolo-control.ts'
import { mountAgentExecutionModeControl } from './agent-execution-mode-control.ts'
import { mountContainerRunControl } from './container-run-control.ts'
import {
  activeProjectThreadOf,
  getActiveThreadOwner,
  sameProjectThreadBesidesDraft,
} from '../controller/active-thread-owner.ts'
import { expectString } from '@shared/unknown-value.ts'
import { isAcpModel } from '@shared/acp.ts'
import { fetchModelOptions, modelDisplayLabel, type ModelOption } from './model-options.ts'
import { LOCAL_MODEL_SUFFIX } from '@shared/model-display.ts'
import { contextFitAdvice } from '@shared/context-window-advice.ts'
import { isLocalModel } from '@copse/llm/estimate-cost.ts'
import type { ReasoningLevel } from '@copse/llm/model-parameters.ts'
import { agentProfilesSchema, findAgentProfile, type AgentProfile } from '@shared/agent-profiles.ts'
import { commitThreadModelSelection } from '../controller/model-selection.ts'
import { mark as perfMark } from '../perf.ts'
import type { GitPromptState } from '@shared/types/git.ts'
import {
  formatRecordingClock,
  subscribeActiveRecordings,
  type ActiveRecording,
} from '../recording/active-recordings.ts'
import { isTypingTarget } from '../keyboard-shortcuts.ts'
import { isAnyDialogOpen } from './dialog-shell.ts'
import { selectActiveWorkspace } from '../controller/active-workspace.ts'

export interface MountInputBarOptions {
  /** A replica submits to its owning desktop instead of running a local queue. */
  transport?: ChatTransport
  /**
   * Dock the portrait panel tabs to the chat/panel seam instead of making them
   * part of the floating composer card. Tests that mount the input in isolation
   * can omit this and keep all generated UI under their fixture root.
   */
  portraitPanelHost?: HTMLElement
}

/** One image in the composer, with the fidelity chosen for it (default `auto`). */
interface AttachedImage {
  dataUrl: string
  mimeType: string
  detail?: ImageDetail
}

/**
 * Menu copy for each fidelity. Says what it costs as well as what it does —
 * `low` is the one with a consequence worth warning about, because it
 * downsamples far enough that text in a screenshot stops being readable.
 */
const IMAGE_DETAIL_LABELS: Record<ImageDetail, string> = {
  auto: 'Auto detail (provider decides)',
  low: 'Low detail — cheapest, text may be unreadable',
  high: 'High detail — full fidelity, most tokens',
}

/** Whether a paste outside the composer was aimed at another input surface. */
function pasteBelongsElsewhere(target: EventTarget | null): boolean {
  if (isAnyDialogOpen() || isTypingTarget(target)) return true
  return target instanceof Element && target.closest('.monaco-editor, .xterm') !== null
}

/** How long an Escape-armed stop waits for its confirming Escape or Enter. */
const STOP_PENDING_TIMEOUT_MS = 3_000
/** Keys that neither confirm nor cancel an armed stop. */
const STOP_SHORTCUT_PASSTHROUGH_KEYS = new Set([
  'Escape',
  'Enter',
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
])

export function mountInputBar(
  root: HTMLElement,
  store: AppStore,
  api: ApiClient,
  opts: MountInputBarOptions = {},
): {
  handleStopShortcut: (key: 'Escape' | 'Enter', target?: EventTarget | null) => boolean
  openModelPicker: () => void
  unmount: () => void
} {
  if (opts.transport) return mountRemoteComposer(root, store, api, opts.transport)
  const chips = el('div', { class: 'attachment-chips' })
  // Running pane recordings. A separate row from `chips`, which is cleared on
  // send and thread switch: a recording outlives both until it is stopped.
  const recordingChips = el('div', { class: 'attachment-chips recording-chips' })
  const { composer, submitBtn, stopBtn } = createChatComposer()
  // Hidden native file picker driven by the paperclip button — gives an
  // explicit "browse" affordance alongside drag-and-drop and @-mentions.
  const fileInput = el('input', {
    class: 'attach-file-input',
    type: 'file',
    multiple: '',
    hidden: '',
    'aria-hidden': 'true',
    tabindex: '-1',
  })
  const attachBtn = el(
    'button',
    {
      class: 'attach-btn',
      type: 'button',
      'aria-label': 'Attach files',
      'data-tooltip': 'Attach files',
      'data-tooltip-placement': 'top',
    },
    outlineIcon(
      'attach',
      [
        'm21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48',
      ],
      'attach-btn-icon',
    ),
  )
  // Stop and Send/Queue sit together in a flex row so the Send/Queue button's
  // width (it grows for "Queue") pushes Stop along with it instead of the two
  // overlapping at a hardcoded offset.
  // Where a message goes when the thread has a container run (A14): on to
  // the container, continuing that run, or to the thread's own agent. Hidden
  // on a thread with no run; the container is the default right after one.
  const targetSelect = el('select', {
    class: 'composer-target',
    'aria-label': 'Send this message to',
    hidden: '',
  })
  const targetContainer = el('option', { value: 'container' }, 'To container')
  const targetThread = el('option', { value: 'thread' }, 'To thread')
  targetSelect.append(targetContainer, targetThread)
  const submitRow = el('div', { class: 'submit-row' }, targetSelect, stopBtn, submitBtn)
  // The Send button is positioned relative to this row (not the whole input
  // bar), so it sits inside the textarea box and never overlaps the footer.
  const inputRow = el('div', { class: 'input-row' }, composer.el, attachBtn, fileInput, submitRow)
  const branchWarningText = el('span', { class: 'composer-branch-warning-text' })
  const checkoutBranchBtn = el(
    'button',
    { type: 'button', class: 'composer-branch-checkout-btn composer-banner-action' },
    'Check out',
  )
  // The guard is advisory: alongside checking the bound branch back out, the
  // user can rebind the thread to whatever is checked out now and keep going.
  const continueBranchBtn = el(
    'button',
    { type: 'button', class: 'composer-branch-continue-btn composer-banner-action' },
    'Continue here',
  )
  const branchWarning = el(
    'div',
    {
      class: 'composer-branch-warning composer-banner',
      role: 'status',
      'aria-live': 'polite',
      hidden: '',
    },
    el('span', { class: 'composer-banner-icon', 'aria-hidden': 'true' }, '!'),
    branchWarningText,
    checkoutBranchBtn,
    continueBranchBtn,
  )
  const dirtyWarningText = el(
    'span',
    { class: 'composer-dirty-warning-text composer-banner-text' },
    'This checkout has uncommitted changes. Work will run on top of them.',
  )
  const useWorktreeBtn = el(
    'button',
    { type: 'button', class: 'composer-dirty-worktree-btn composer-banner-action' },
    'Use an isolated worktree',
  )
  const sendDirtyAnywayBtn = el(
    'button',
    { type: 'button', class: 'composer-dirty-send-btn composer-banner-action' },
    'Send anyway',
  )
  // Shown once, before the first message of a thread that is about to commit
  // to the shared checkout while it is dirty (#2503). The shared checkout is
  // the user's own working copy, so a turn starting on top of uncommitted
  // changes can tangle with or clobber them; an isolated worktree starts
  // clean from the same commit instead.
  const dirtyWarning = el(
    'div',
    {
      class: 'composer-dirty-warning composer-banner',
      role: 'status',
      'aria-live': 'polite',
      hidden: '',
    },
    el('span', { class: 'composer-banner-icon', 'aria-hidden': 'true' }, '!'),
    dirtyWarningText,
    useWorktreeBtn,
    sendDirtyAnywayBtn,
  )
  const imageCompatibilityText = el('span', {
    class: 'composer-image-warning-text composer-banner-text',
  })
  const useImageModelBtn = el(
    'button',
    { type: 'button', class: 'composer-image-model-btn composer-banner-action', hidden: '' },
    'Use image model',
  )
  const describeImagesBtn = el(
    'button',
    { type: 'button', class: 'composer-image-describe-btn composer-banner-action', hidden: '' },
    'Describe image',
  )
  const descriptionPickerHost = el('span', { class: 'composer-image-description-picker' })
  const descriptionActions = el(
    'fieldset',
    { class: 'composer-image-description-actions', 'aria-label': 'Image description', hidden: '' },
    describeImagesBtn,
    descriptionPickerHost,
  )
  const sendWithoutImagesBtn = el(
    'button',
    { type: 'button', class: 'composer-image-without-btn composer-banner-action' },
    'Send without image',
  )
  const imageCompatibilityWarning = el(
    'div',
    {
      class: 'composer-image-warning composer-banner',
      role: 'status',
      'aria-live': 'polite',
      hidden: '',
    },
    el('span', { class: 'composer-banner-icon', 'aria-hidden': 'true' }, '!'),
    imageCompatibilityText,
    useImageModelBtn,
    descriptionActions,
    sendWithoutImagesBtn,
  )
  // Sits beside the model picker it talks about: the thread no longer fits (or
  // barely fits) the model selected for it. Recomputed from the same pre-send
  // estimate that drives the context wheel, so picking a model updates it at once.
  const contextFitText = el('span', {
    class: 'composer-context-warning-text composer-banner-text',
  })
  const contextFitModelBtn = el(
    'button',
    { type: 'button', class: 'composer-context-model-btn composer-banner-action' },
    'Choose another model',
  )
  const contextFitWarning = el(
    'div',
    {
      class: 'composer-context-warning composer-banner',
      role: 'status',
      'aria-live': 'polite',
      hidden: '',
    },
    el('span', { class: 'composer-banner-icon', 'aria-hidden': 'true' }, '!'),
    contextFitText,
    contextFitModelBtn,
  )
  let footerOverflow: ReturnType<typeof mountFooterOverflow> | null = null
  const guardedYolo = mountGuardedYoloControl(api, getActiveThreadId, () => {
    footerOverflow?.update()
  })
  // The control's own mount reports state before the const below is assigned;
  // the picker reads the control, so it waits for the mount to finish. The
  // thread the picker last chose a default for lives here too: the picker
  // runs from this mount, so its state has to exist before it.
  let containerRunMounted = false
  // Experimental and off by default (Settings › Experimental): the menu entry
  // and the composer's target picker exist only once the user turned it on.
  let containerRunsEnabled = false
  const refreshContainerRunsSetting = async (): Promise<void> => {
    const enabled = await api.settings.get('containerRunsEnabled').catch(() => undefined)
    const next = enabled === true
    if (next === containerRunsEnabled) return
    containerRunsEnabled = next
    footerOverflow?.update()
    updateTargetPicker()
  }
  // The thread and run the picker last chose a default for: a run that
  // settles is a new default (the container), not a choice the user made.
  let targetDefaultKey: string | null = null
  const containerRun = mountContainerRunControl(
    api,
    {
      store,
      getActiveThreadId,
      getActiveProjectId: () => store.getState().activeProjectId,
      getModel: footerChatModel,
      getDraft: () => composer.value,
      clearDraft: () => {
        composer.clear()
      },
    },
    () => {
      footerOverflow?.update()
      updateTargetPicker()
    },
  )
  containerRunMounted = true
  updateTargetPicker()
  void refreshContainerRunsSetting()
  const planControl = mountThreadPlanControl(api, store, async (threadId, text): Promise<void> => {
    if (getActiveThreadId() !== threadId)
      throw new Error('Select the plan’s task before continuing.')
    const context = composer.expandedValue().trim()
    composer.value = context ? `${text}\n\nAdditional context:\n${context}` : text
    persistComposerDraft()
    // Use the ordinary checkout, attachment, submission and draft-consumption path.
    // If preflight needs attention, the complete prompt stays ready in the composer.
    await submit()
  })
  // Experimental and off by default (Settings › Experimental): container, ACP,
  // remote, and plugin-hosted executors fail closed while a plan is active, and
  // completion is agent-reported rather than host-verified, so the button stays
  // hidden until the user opts in.
  planControl.button.hidden = true
  let planModeEnabled = false
  const refreshPlanModeSetting = async (): Promise<void> => {
    const enabled = await api.settings.get('planModeEnabled').catch(() => undefined)
    const next = enabled === true
    if (next === planModeEnabled) return
    planModeEnabled = next
    planControl.button.hidden = !planModeEnabled
  }
  void refreshPlanModeSetting()
  const footer = el('div', { class: 'input-footer' })
  const modelHost = el('div', { class: 'footer-model-host' })
  const executionMode = mountAgentExecutionModeControl(
    store,
    () => isAcpModel(footerChatModel()),
    () => footerOverflow?.update(),
  )
  const checkoutHost = el('div', { class: 'footer-checkout-host' })
  const checkoutBtn = el('button', {
    type: 'button',
    class: 'footer-checkout-btn',
    'aria-haspopup': 'menu',
    'aria-expanded': 'false',
  })
  const checkoutMenu = el('div', { class: 'footer-checkout-menu', role: 'menu', hidden: '' })
  const sharedCheckoutBtn = el(
    'button',
    { type: 'button', role: 'menuitem', 'data-checkout-choice': 'shared' },
    'Shared checkout',
  )
  const isolatedCheckoutBtn = el(
    'button',
    { type: 'button', role: 'menuitem', 'data-checkout-choice': 'worktree' },
    'Isolated worktree',
  )
  checkoutMenu.append(sharedCheckoutBtn, isolatedCheckoutBtn)
  checkoutHost.append(checkoutBtn, checkoutMenu)
  const branchHost = el('div', { class: 'footer-branch-host' })
  // Where a placed thread's turns run (R10): on its Copse machine, not here.
  const placementChip = el('span', {
    class: 'footer-placement ui-badge',
    'data-testid': 'footer-placement',
    role: 'note',
    hidden: '',
  })
  const updatePlacementChip = (): void => {
    const { activeProjectId, activeThreadId } = store.getState()
    const placement =
      activeProjectId === null || activeThreadId === null
        ? null
        : threadPlacementOf(activeProjectId, activeThreadId)
    placementChip.hidden = placement === null
    if (placement === null) return
    const labels = placementLabels(placement)
    placementChip.textContent = labels.chip
    placementChip.classList.toggle('is-coming-back', placement.comingBack)
    // The explanation is read out and shown on hover and focus, not in a title alone.
    placementChip.setAttribute('aria-label', `${labels.chip}. ${labels.explanation}`)
    placementChip.setAttribute('data-tooltip', labels.explanation)
    placementChip.setAttribute('data-tooltip-placement', 'top')
    placementChip.tabIndex = 0
  }
  updatePlacementChip()
  const usageGroup = el('div', { class: 'footer-usage-group' })
  const queueIndicator = el('span', { class: 'footer-queue', hidden: '', 'aria-live': 'polite' })
  const contextWheel = createContextWheel()
  // Appends its chip first, so it sits left of the wheel/queue/usage widgets.
  const indexStatusChip = mountFooterIndexStatus(usageGroup, api)
  usageGroup.append(contextWheel.root, queueIndicator)
  footer.append(
    modelHost,
    executionMode.element,
    checkoutHost,
    branchHost,
    placementChip,
    planControl.button,
  )
  footerOverflow = mountFooterOverflow(footer, [
    {
      label: executionMode.menuLabel,
      hidden: (): boolean => !getActiveThreadId() || !isAcpModel(footerChatModel()),
      onClick: executionMode.open,
    },
    {
      label: guardedYolo.menuLabel,
      hidden: (): boolean => !getActiveThreadId(),
      onClick: guardedYolo.toggle,
    },
    {
      label: containerRun.menuLabel,
      hidden: (): boolean => !containerRunsEnabled || !getActiveThreadId(),
      onClick: containerRun.open,
    },
    {
      label: 'Copy thread ID',
      hidden: (): boolean => !store.getState().developerMode || !getActiveThreadId(),
      onClick: copyThreadId,
    },
    {
      label: 'Export conversation (JSONL)',
      hidden: (): boolean =>
        !store.getState().developerMode || !threadHasExportableContent(getActiveThread(store)),
      onClick: (): void => {
        const thread = getActiveThread(store)
        if (!threadHasExportableContent(thread)) return
        void downloadThreadJsonl(api, thread).catch((error: unknown) => {
          showErrorToast('Export conversation failed', error)
        })
      },
    },
    {
      label: 'Export thread folder (ZIP)',
      hidden: (): boolean =>
        !store.getState().developerMode ||
        store.getState().activeProjectId === null ||
        !threadHasExportableContent(getActiveThread(store)),
      onClick: exportThreadArchive,
    },
    // Debug trace and Share trace are the two "something went wrong here" exits,
    // so unlike the diagnostics above them they are not behind Developer mode —
    // the user who needs them is by definition not the one who went looking for
    // a developer setting first.
    {
      label: 'Debug trace',
      hidden: (): boolean =>
        store.getState().activeProjectId === null ||
        !threadHasExportableContent(getActiveThread(store)),
      onClick: debugTrace,
    },
    {
      label: 'Create follow-up thread',
      hidden: (): boolean =>
        store.getState().activeProjectId === null ||
        !threadHasExportableContent(getActiveThread(store)),
      onClick: (): void => {
        const threadId = getActiveThreadId()
        if (threadId) createFollowUpThread(store, api, threadId)
      },
    },
    {
      label: 'Share trace',
      hidden: (): boolean => !threadHasExportableContent(getActiveThread(store)),
      onClick: shareTrace,
    },
  ])
  footer.append(usageGroup)
  const footerCompact = bindFooterCompactLayout(footer, () => {
    updateFooter()
  })
  // Portrait / bottom-pinned chrome: a labeled panel-mode row docked to the
  // thread/panel seam so users can flip modes without climbing to the titlebar.
  // Hidden via CSS unless `.is-portrait-chrome`.
  const portraitPanelControls = mountPanelModeControls(store, api, {
    // Own class only — do not share `.titlebar-panel-controls` or titlebar e2e
    // / click selectors (`.titlebar-panel-controls [aria-label=…]`) collide.
    className: 'portrait-panel-bar',
    alwaysShowLabels: 'all',
    enableOverflow: true,
  })
  /** Concrete model for footer chrome — never the Settings-only best-value sentinel. */
  function footerChatModel(): string {
    const thread = getActiveThread(store)
    const raw = thread?.model ?? store.getState().settings?.model ?? DEFAULT_APP_CHAT_MODEL
    return isBestValueChatModel(raw) ? FALLBACK_APP_CHAT_MODEL : raw
  }

  /**
   * When an automatic selector is active, use the last concrete route for both
   * its display label and coverage badge.
   */
  function footerResolvedModel(current: string): string | undefined {
    if (!isDynamicModel(current)) return undefined
    const thread = getActiveThread(store)
    if (!thread) return undefined
    return (
      thread.resolvedModel ??
      [...thread.messages].reverse().find((m) => m.role === 'assistant' && m.model)?.model
    )
  }

  // Saved named profiles, refreshed whenever the picker loads. Kept so the
  // trigger can name the chat's profile without waiting for a fetch.
  let agentProfiles: readonly AgentProfile[] = []
  async function loadAgentProfiles(): Promise<readonly AgentProfile[]> {
    const raw = await api.settings.get('agentProfiles').catch(() => undefined)
    const parsed = agentProfilesSchema.safeParse(raw ?? [])
    agentProfiles = parsed.success ? parsed.data : []
    return agentProfiles
  }

  function activeProfile(): AgentProfile | undefined {
    return findAgentProfile(agentProfiles, getActiveThread(store)?.profileId)
  }

  function footerModelDisplayLabel(current: string): string | undefined {
    const profile = activeProfile()
    const label = footerModelBaseLabel(current)
    return profile ? `${profile.name} · ${label ?? modelDisplayLabel(current)}` : label
  }

  function footerModelBaseLabel(current: string): string | undefined {
    const resolved = footerResolvedModel(current)
    if (current === MATCH_PROMPT_MODEL_SELECTOR) {
      return resolved ? `Auto — ${modelDisplayLabel(resolved)}` : 'Match task'
    }
    // Run the resolved route through the same label formatter the picker uses
    // (OpenRouter/cloud friendly), so `openrouter:minimax/minimax-m3` renders
    // as "MiniMax M3" rather than the raw id.
    return resolved ? modelDisplayLabel(resolved) : undefined
  }

  function footerRecentModels(): string[] {
    const { threads, settings } = store.getState()
    return [...threads]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((thread) => {
        const raw = thread.model ?? settings?.model ?? DEFAULT_APP_CHAT_MODEL
        return isBestValueChatModel(raw) ? FALLBACK_APP_CHAT_MODEL : raw
      })
  }

  function selectChatModel(model: string): void {
    const thread = getActiveThread(store)
    if (!thread) return
    // Best-value is Settings-only; the footer list never offers it. If a stale
    // value somehow arrives, ignore it — blank-thread resolution owns that mode.
    if (isBestValueChatModel(model)) return
    const from = thread.model ?? store.getState().settings?.model
    commitThreadModelSelection(store, api, thread.id, 'user', from, model)
    // The picker reloads its selectors on refresh, so the effort row follows
    // the new model's ladder — or disappears when it has none.
    modelPicker.refresh()
    updateFooter()
    // The context window depends on the model, so re-estimate the footer wheel
    // against the newly selected model rather than waiting for the next keystroke.
    void runContextEstimate()
    void refreshAutomaticCheckoutPreview()
    void refreshImageCompatibilityWarning()
  }

  // Per-chat effort, offered by the model picker alongside the chosen model's
  // own selectors. Writes to the thread, so it lasts as long as the
  // conversation and never re-tunes the model itself.
  function selectReasoning(reasoning: ReasoningLevel | undefined): void {
    const thread = getActiveThread(store)
    if (!thread) return
    const threads = store.getState().threads.map((t) =>
      t.id !== thread.id
        ? t
        : {
            ...t,
            ...(reasoning === undefined ? {} : { reasoning }),
            updatedAt: Date.now(),
          },
    )
    // Clearing the override has to delete the field rather than write
    // undefined, or the thread keeps a key that reads as "set" next time.
    if (reasoning === undefined) {
      const target = threads.find((t) => t.id === thread.id)
      if (target) Reflect.deleteProperty(target, 'reasoning')
    }
    store.setState({ threads })
    modelPicker.refresh()
  }

  // A profile sets the chat's model and effort as the pickers would, and is
  // remembered on the thread so main adds its instructions to every turn.
  // Choosing "None" only drops the instructions; the model and effort stay.
  function selectProfile(profileId: string | undefined): void {
    const thread = getActiveThread(store)
    if (!thread) return
    const profile = findAgentProfile(agentProfiles, profileId)
    if (profileId !== undefined && !profile) return
    if (profile?.model && !isBestValueChatModel(profile.model)) {
      commitThreadModelSelection(
        store,
        api,
        thread.id,
        'user',
        thread.model ?? store.getState().settings?.model,
        profile.model,
      )
    }
    const threads = store.getState().threads.map((t) => {
      if (t.id !== thread.id) return t
      const { profileId: _previous, ...rest } = t
      const next = { ...rest, ...(profile ? { profileId: profile.id } : {}), updatedAt: Date.now() }
      if (!profile) return next
      const { reasoning: _reasoning, ...withoutReasoning } = next
      return profile.reasoning
        ? { ...withoutReasoning, reasoning: profile.reasoning }
        : withoutReasoning
    })
    store.setState({ threads })
    store.emit('threads_changed')
    updateFooter()
    void refreshImageCompatibilityWarning()
    void runContextEstimate()
  }

  const modelPicker = mountFooterModelPicker(modelHost, api, footerChatModel, selectChatModel, {
    formatCurrentLabel: footerModelDisplayLabel,
    getCurrentRoute: footerResolvedModel,
    isAgentManaged: () => getActiveThread(store)?.executionMode === 'agent',
    isSshWorkspace: (): boolean => {
      const { activeProjectId, projects } = store.getState()
      if (!activeProjectId) return false
      return Boolean(projects.find((p) => p.id === activeProjectId)?.sshHost)
    },
    onClose: (): void => {
      composer.focus()
    },
    getRecentModels: footerRecentModels,
    getReasoning: () => getActiveThread(store)?.reasoning,
    onSelectReasoning: selectReasoning,
    loadProfiles: loadAgentProfiles,
    getProfileId: () => getActiveThread(store)?.profileId,
    onSelectProfile: selectProfile,
  })
  // Name the chat's profile on the trigger from the first paint; the
  // settings_changed handler below reloads it with the rest of the picker.
  const syncProfileLabel = (): void => {
    void loadAgentProfiles().then(() => {
      modelPicker.sync()
    })
  }
  syncProfileLabel()
  // Re-sync the picker whenever the active thread changes (new thread,
  // thread switch, or thread deletion that shifts the active pointer), and when
  // the project changes so ACP options hide/show with SSH workspaces.
  // Deliberately still `threads_changed`, not a selection of the active thread:
  // `refresh()` refetches the provider catalog for the thread's model, and the
  // turn-start route pin (`turn_parameters`) changes that model but takes the
  // lighter `thread_model_resolved` → `sync()` path. A selection would refetch
  // the catalog on every auto-routed turn and relabel the picker.
  store.on('threads_changed', () => {
    modelPicker.refresh()
    void refreshAutomaticCheckoutPreview()
  })
  store.on('projects_changed', () => {
    modelPicker.refresh()
    void refreshAutomaticCheckoutPreview()
  })
  const branchControl = mountFooterBranchStatus(branchHost, store, api)

  function copyThreadId(): void {
    const id = getActiveThreadId()
    if (!id) return
    void navigator.clipboard
      .writeText(id)
      .then(() => showToast('Copied thread ID', { durationMs: 1500 }))
      .catch((error: unknown) => {
        showErrorToast('Failed to copy thread ID', error)
      })
  }

  function exportThreadArchive(): void {
    const thread = getActiveThread(store)
    const projectId = store.getState().activeProjectId
    if (projectId === null || !threadHasExportableContent(thread)) return
    void downloadThreadArchive(api, projectId, thread).catch((error: unknown) => {
      showErrorToast('Export thread folder failed', error)
    })
  }

  function shareTrace(): void {
    const thread = getActiveThread(store)
    if (!threadHasExportableContent(thread)) return
    void downloadThreadJsonl(api, thread).catch((error: unknown) => {
      showErrorToast('Export conversation failed', error)
    })
    void api.shell.openExternal(buildShareTraceIssueUrl(thread)).catch((error: unknown) => {
      showErrorToast('Share trace failed', error)
    })
  }

  /**
   * Hand this thread's trace to a fresh thread and ask what went wrong in it.
   *
   * Everything the model needs is the zip — the same archive "Export thread
   * folder (ZIP)" downloads — attached to a new conversation rather than saved to
   * disk, so the diagnosis happens where the user already is. The draft prompt is
   * deliberately left unsent: only the person who watched the run knows which
   * part of it looked wrong, and the draft ends on a line for them to say so.
   */
  async function startDebugTrace(): Promise<void> {
    const thread = getActiveThread(store)
    const projectId = store.getState().activeProjectId
    if (projectId === null || !threadHasExportableContent(thread)) return
    // Zip before switching away: a failed export should leave the user on the
    // thread they were reading, not on an empty one with nothing attached.
    const { bytes, build } = await api.threads.exportArchive(projectId, thread.id)
    const name = `${threadExportBaseName(thread)}.zip`
    // Persist whatever is in the composer to its own thread before switching.
    store.emit('composer_draft_flush')
    const debugThreadId = createThread(store, buildDebugTracePrompt(thread, name, build))
    // A title now, rather than one auto-suggested from the first message later:
    // the sidebar should say which thread this is about before it is ever sent.
    setThreadTitle(store, debugThreadId, debugTraceThreadTitle(thread))
    // `threads_changed` has already switched the composer to the new thread, so
    // the archive is stored under *its* blobs and lives as long as it does.
    // `.slice` narrows the transferred view to exactly its own bytes, which is
    // what the attach path re-wraps.
    await addArchiveChip({
      name,
      bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    })
    // Focusing an unfocused contenteditable with a newly replaced draft can
    // create a selection at its start and scroll the symptom line out of view.
    // Establish the intended insertion point before Chromium focuses it.
    const end = composer.value.length
    composer.setSelectionRange(end, end)
    composer.focus()
  }

  function debugTrace(): void {
    void startDebugTrace().catch((error: unknown) => {
      showErrorToast('Debug trace failed', error)
    })
  }

  const checkoutErrorText = el('span', {
    class: 'composer-checkout-error-text composer-banner-text',
  })
  const checkoutRetryBtn = el(
    'button',
    { type: 'button', class: 'composer-checkout-retry-btn composer-banner-action' },
    'Retry',
  )
  const checkoutError = el(
    'div',
    {
      class: 'composer-checkout-error composer-banner composer-banner-danger',
      role: 'alert',
      hidden: '',
    },
    checkoutErrorText,
    checkoutRetryBtn,
  )
  // The advisory strips own the top of the card, so whichever one is showing
  // reads as a banner over the whole composer. Attachments sit under the draft
  // they belong to instead — see `root.insertBefore(chips, inputRow)` below,
  // which has to wait for the follow-up row to be mounted first.
  root.append(
    guardedYolo.element,
    containerRun.element,
    branchWarning,
    dirtyWarning,
    checkoutError,
    imageCompatibilityWarning,
    contextFitWarning,
    inputRow,
    footer,
  )
  const portraitPanelHost = opts.portraitPanelHost ?? root
  portraitPanelHost.append(portraitPanelControls.element)

  let refreshClientActions: () => void = () => {}
  const followUps = mountFollowUpSuggestions(
    store,
    api,
    (prompt) => {
      composer.value = prompt
      void submit()
    },
    () => {
      refreshClientActions()
    },
  )
  root.insertBefore(followUps.root, inputRow)
  // Directly above the draft, below the suggestions: attachments are part of
  // the message being composed, not chrome for the whole composer.
  root.insertBefore(chips, inputRow)
  root.insertBefore(recordingChips, chips)
  const defaultPlaceholder = 'Message…'
  const followUpPlaceholder = 'Send follow-up'

  const nextStepHint = mountNextStepHint(store, api, () => {
    updateComposerPlaceholder()
    refreshClientActions()
  })

  // The one writer for the composer placeholder: a Tab-completable next step
  // wins (it is this turn's content, not a generic nudge), then the follow-up
  // bubbles' nudge, then the default. `data-next-step` drives the CSS "Tab"
  // keycap beside the placeholder text.
  // The placeholder only shows in an empty composer (CSS `:empty`), so the
  // hint naturally hides while the user types and returns if they clear the
  // draft — Tab stays available either way.
  function updateComposerPlaceholder(): void {
    const hint = nextStepHint.current()
    if (hint !== null) {
      composer.setPlaceholder(hint)
      composer.el.setAttribute('data-next-step', '')
      composer.el.setAttribute('aria-description', `Press Tab to insert: ${hint}`)
      return
    }
    composer.el.removeAttribute('data-next-step')
    composer.el.removeAttribute('aria-description')
    composer.setPlaceholder(followUps.root.hidden ? defaultPlaceholder : followUpPlaceholder)
  }

  let attachedFiles: { path: string; content: string }[] = []
  let attachedImages: AttachedImage[] = []
  // Attached videos (screen recordings). Stored on disk and referenced by path —
  // the media never enters the prompt, so unlike images these cost no context.
  // The agent reads them through the `video_frames` tool.
  let attachedVideos: VideoAttachmentRef[] = []
  let attachedArchives: ArchiveAttachmentRef[] = []
  // `@`-referenced past threads (#644): the agent gets a path reference + steering
  // preamble, nothing inlined. Composer-only state, like file/image chips.
  let attachedThreads: AttachedThreadRef[] = []
  // `@shell` snapshots: scrollback inlined like a paste/file block.
  let attachedShells: AttachedShellRef[] = []
  let imageCompatibilitySeq = 0
  let recommendedImageModel: ModelOption | null = null
  let recommendedDescriptionModel: ModelOption | null = null
  let imageDescriptionInProgress = false
  let imageDescriptionSeq = 0
  let selectedDescriptionModel: string | null = null
  let descriptionModels: ModelOption[] = []
  let descriptionPicker: ModelPicker | null = null
  const checkoutChoices = new Map<string, ThreadWorktreeChoice>()
  // Threads whose dirty-checkout advisory (#2503) the user has already acted
  // on — either action counts as "acted on" so a retried first send (e.g.
  // after a failed checkout) does not re-ask.
  const dirtyWarningAcknowledged = new Set<string>()
  const checkoutPreparations = new Set<string>()
  const checkoutErrors = new Map<string, string>()
  let automaticCheckoutMode: 'shared' | 'worktree' = 'shared'
  let automaticMayDefer = false
  let automaticCheckoutPreviewSeq = 0

  // Action text and description attribution use the undecorated name supplied
  // by the option owner. Parsing punctuation would truncate custom model names.
  function shortModelLabel(option: ModelOption): string {
    const name = option.shortLabel ?? option.label
    return name.endsWith(LOCAL_MODEL_SUFFIX) ? name.slice(0, -LOCAL_MODEL_SUFFIX.length) : name
  }

  function appendImageDescription(text: string, modelLabel: string, description: string): string {
    const prefix = text.trim() ? `${text.trim()}\n\n` : ''
    return `${prefix}[Image description generated by ${modelLabel}]\n${description}\n[End image description]`
  }

  function currentWorkspaceIsSsh(): boolean {
    const { activeProjectId, projects } = store.getState()
    if (!activeProjectId) return false
    return Boolean(projects.find((project) => project.id === activeProjectId)?.sshHost)
  }

  async function incompatibleImageModel(): Promise<{
    selected: ModelOption
    recommended: ModelOption | null
    descriptionModel: ModelOption | null
    descriptionModels: ModelOption[]
  } | null> {
    if (attachedImages.length === 0) return null
    const model = footerChatModel()
    let options: ModelOption[]
    try {
      options = await fetchModelOptions(api, model, {
        sshWorkspace: currentWorkspaceIsSsh(),
      })
    } catch {
      // Custom/local endpoints often cannot advertise modalities. A failed
      // lookup is unknown, never evidence that the prompt should be blocked.
      return null
    }
    const selected = options.find((option) => option.value === model)
    if (selected?.supportsImages !== false) return null

    const supported = options.filter(
      (option) => option.supportsImages === true && !option.disabled && Boolean(option.value),
    )
    const recentRecommendation = footerRecentModels()
      .filter((value) => value !== model)
      .map((value) => supported.find((option) => option.value === value))
      .find((option) => option !== undefined)
    return {
      selected,
      recommended:
        recentRecommendation ?? supported.find((option) => option.value !== model) ?? null,
      // Prefer a local vision model for the image→text handoff. It keeps the
      // image on-device even when the final text-only model is remote.
      descriptionModels: supported,
      descriptionModel:
        supported.find((option) => option.value === selectedDescriptionModel) ??
        supported.find((option) => option.value.startsWith('lmstudio:')) ??
        recentRecommendation ??
        supported.find((option) => option.value !== model) ??
        null,
    }
  }

  function hideImageCompatibilityWarning(): void {
    imageCompatibilitySeq++
    recommendedImageModel = null
    recommendedDescriptionModel = null
    imageCompatibilityWarning.hidden = true
    descriptionPicker?.destroy()
    descriptionPicker = null
  }

  function updateDescriptionControl(): void {
    const descriptor = recommendedDescriptionModel
    descriptionActions.hidden = descriptor === null
    describeImagesBtn.hidden = descriptor === null
    if (!descriptor) {
      descriptionPicker?.destroy()
      descriptionPicker = null
      return
    }
    const local = descriptor.value.startsWith('lmstudio:')
    describeImagesBtn.textContent = `${local ? 'Describe locally with' : 'Describe with'} ${shortModelLabel(descriptor)}`
    if (!descriptionPicker) {
      descriptionPicker = mountModelPicker(
        descriptionPickerHost,
        () => recommendedDescriptionModel?.value ?? '',
        (value) => {
          const option = descriptionModels.find((candidate) => candidate.value === value)
          if (!option || imageDescriptionInProgress) return
          selectedDescriptionModel = value
          recommendedDescriptionModel = option
          updateDescriptionControl()
        },
        () => Promise.resolve(descriptionModels),
        {
          enableShortcut: false,
          ariaLabel: 'Choose image description model',
          onClose: () => {
            describeImagesBtn.focus()
          },
        },
      )
    } else {
      void descriptionPicker.refresh()
    }
  }

  async function refreshImageCompatibilityWarning(): Promise<void> {
    if (imageDescriptionInProgress) return
    const seq = ++imageCompatibilitySeq
    if (attachedImages.length === 0) {
      hideImageCompatibilityWarning()
      return
    }
    const result = await incompatibleImageModel()
    if (seq !== imageCompatibilitySeq) return
    if (!result) {
      hideImageCompatibilityWarning()
      return
    }
    const count = attachedImages.length
    imageCompatibilityText.textContent = `${shortModelLabel(result.selected)} can’t read image input. Choose an image-capable model, or continue without ${count === 1 ? 'the image' : `the ${String(count)} images`}.`
    recommendedImageModel = result.recommended
    useImageModelBtn.hidden = result.recommended === null
    if (result.recommended) {
      useImageModelBtn.textContent = `Use ${shortModelLabel(result.recommended)}`
    }
    recommendedDescriptionModel = result.descriptionModel
    descriptionModels = result.descriptionModels
    updateDescriptionControl()
    sendWithoutImagesBtn.textContent = count === 1 ? 'Send without image' : 'Send without images'
    imageCompatibilityWarning.hidden = false
  }

  useImageModelBtn.addEventListener('click', () => {
    if (!recommendedImageModel) return
    selectChatModel(recommendedImageModel.value)
    composer.focus()
  })

  contextFitModelBtn.addEventListener('click', (event) => {
    // The picker closes on any document click outside its own subtree, and this
    // button is outside it — without stopping propagation the menu would shut in
    // the same dispatch that opened it.
    event.stopPropagation()
    modelPicker.openMenu()
  })

  function removeAttachedImages(): void {
    attachedImages = []
    chips.querySelectorAll('.image-chip').forEach((chip) => {
      chip.remove()
    })
  }

  function setImageDescriptionBusy(busy: boolean, label?: string): void {
    if (busy) imageCompatibilitySeq++
    imageDescriptionInProgress = busy
    imageCompatibilityWarning.setAttribute('aria-busy', String(busy))
    descriptionActions.disabled = busy
    describeImagesBtn.disabled = busy
    useImageModelBtn.disabled = busy
    sendWithoutImagesBtn.disabled = busy
    submitBtn.disabled = busy
    if (busy && label) describeImagesBtn.textContent = `Describing with ${label}…`
    composer.el.setAttribute('contenteditable', busy ? 'false' : 'plaintext-only')
  }

  describeImagesBtn.addEventListener('click', () => {
    if (!recommendedDescriptionModel || imageDescriptionInProgress) return
    const projectId = store.getState().activeProjectId
    const threadId = getActiveThreadId()
    if (!projectId || !threadId) return
    const seq = ++imageDescriptionSeq
    const descriptor = recommendedDescriptionModel
    const modelLabel = shortModelLabel(descriptor)
    const describedImages = [...attachedImages]
    const images = describedImages.map((image) => image.dataUrl)
    const userPrompt = composer.expandedValue().trim()
    setImageDescriptionBusy(true, modelLabel)
    void api.agent
      .describeImages(projectId, threadId, descriptor.value, userPrompt, images)
      .then(({ text }) => {
        // A thread switch changes the ownership of the composer. Never carry a
        // generated description into a different thread or auto-submit there.
        if (
          seq !== imageDescriptionSeq ||
          getActiveThreadId() !== threadId ||
          store.getState().activeProjectId !== projectId
        )
          return
        // A paste/drop can finish while the request is pending. Only consume
        // the images this description actually saw; leave later attachments.
        const remainingImages = attachedImages.filter((image) => !describedImages.includes(image))
        removeAttachedImages()
        for (const image of remainingImages) {
          addImageChip(image.dataUrl, image.mimeType, image.detail)
        }
        composer.value = appendImageDescription(composer.value, modelLabel, text)
        composer.el.dispatchEvent(new Event('input', { bubbles: true }))
        hideImageCompatibilityWarning()
        scheduleContextEstimate()
        composer.focus()
      })
      .catch((error: unknown) => {
        if (seq !== imageDescriptionSeq) return
        showErrorToast(`Could not describe the image with ${modelLabel}`, error)
      })
      .finally(() => {
        if (seq !== imageDescriptionSeq) return
        setImageDescriptionBusy(false)
        if (getActiveThreadId() === threadId && attachedImages.length > 0) {
          void refreshImageCompatibilityWarning()
        }
      })
  })

  sendWithoutImagesBtn.addEventListener('click', () => {
    removeAttachedImages()
    hideImageCompatibilityWarning()
    scheduleContextEstimate()
    void submit()
  })

  function checkoutChoice(threadId: string): ThreadWorktreeChoice {
    return checkoutChoices.get(threadId) ?? 'automatic'
  }

  function checkoutLabel(choice: ThreadWorktreeChoice): string {
    if (choice === 'worktree') return 'Isolated worktree'
    if (choice === 'shared') return 'Shared checkout'
    return automaticCheckoutMode === 'worktree' ? 'Isolated worktree' : 'Shared checkout'
  }

  async function refreshAutomaticCheckoutPreview(): Promise<void> {
    const seq = ++automaticCheckoutPreviewSeq
    const { activeProjectId } = store.getState()
    const thread = getActiveThread(store)
    // The preview only labels the checkout picker on an uncommitted blank
    // thread. Once checkout preparation binds a choice, synchronous
    // threads/git events still fire, but refreshing then launches Git work for
    // a control that is already hidden and competes with first-token dispatch.
    if (!thread || thread.messages.length > 0 || thread.worktreeChoice) return
    const model = footerChatModel()
    let next: 'shared' | 'worktree' = 'shared'
    let mayDefer = false
    if (activeProjectId) {
      try {
        const preview = await api.agent.previewCheckout(activeProjectId, 'automatic', model)
        next = preview.checkoutMode === 'worktree' ? 'worktree' : 'shared'
        mayDefer = next === 'worktree' && preview.mayDefer === true
      } catch {
        // Main performs the authoritative check. Preview degrades to shared
        // when Git cannot be inspected rather than promising isolation.
      }
    }
    if (seq !== automaticCheckoutPreviewSeq) return
    automaticCheckoutMode = next
    automaticMayDefer = mayDefer
    updateCheckoutControl()
  }

  function updateCheckoutControl(): void {
    const thread = getActiveThread(store)
    const error = thread ? checkoutErrors.get(thread.id) : undefined
    checkoutErrorText.textContent = error ?? ''
    checkoutError.hidden = error === undefined
    const checkoutPreparationInProgress = thread ? checkoutPreparations.has(thread.id) : false
    if (!thread) {
      checkoutHost.hidden = true
      checkoutMenu.hidden = true
      checkoutBtn.setAttribute('aria-expanded', 'false')
      return
    }
    const hidden = thread.messages.length > 0 || Boolean(thread.worktreeChoice)
    checkoutHost.hidden = hidden
    if (hidden) {
      checkoutMenu.hidden = true
      checkoutBtn.setAttribute('aria-expanded', 'false')
      return
    }
    checkoutBtn.disabled = checkoutPreparationInProgress
    const selectedCheckout = checkoutChoice(thread.id)
    const deferred =
      !checkoutPreparationInProgress && selectedCheckout === 'automatic' && automaticMayDefer
    const description = deferred
      ? 'Copse can start by reading your checkout. It creates an isolated worktree for edits, or sooner if the base branch needs updating.'
      : null
    setTooltip(checkoutBtn, description)
    if (description) checkoutBtn.setAttribute('aria-description', description)
    else checkoutBtn.removeAttribute('aria-description')
    checkoutBtn.textContent = checkoutPreparationInProgress
      ? 'Preparing checkout…'
      : deferred
        ? 'Worktree as needed'
        : checkoutLabel(selectedCheckout)
  }

  function hideCheckoutError(): void {
    const id = getActiveThreadId()
    if (id) checkoutErrors.delete(id)
    checkoutError.hidden = true
    checkoutErrorText.textContent = ''
  }

  function checkoutErrorMessage(error: unknown): string {
    return ipcErrorMessage(error, 'Could not prepare the checkout')
  }

  function selectCheckout(choice: ThreadWorktreeChoice): void {
    const id = getActiveThreadId()
    if (!id) return
    checkoutChoices.set(id, choice)
    checkoutMenu.hidden = true
    checkoutBtn.setAttribute('aria-expanded', 'false')
    hideCheckoutError()
    updateCheckoutControl()
    composer.focus()
  }

  const currentThreadRefs = (): ThreadRefAttachment[] =>
    attachedThreads.map((t) => ({
      title: t.title || 'Untitled thread',
      date: relativeDate(t.updatedAt),
      spinePath: t.spinePath,
    }))

  const currentShellBlocks = (): { label: string; content: string }[] =>
    attachedShells.map((s) => ({
      label: `Shell: ${s.label}`,
      content: s.content,
    }))

  const currentVideoRefs = (): VideoRefAttachment[] =>
    attachedVideos.map((v) => ({
      path: v.path,
      name: v.name,
      size: formatByteSize(v.sizeBytes),
    }))

  const currentArchiveRefs = (): ArchiveRefAttachment[] =>
    attachedArchives.map((a) => ({
      path: a.path,
      name: a.name,
      size: formatByteSize(a.sizeBytes),
    }))
  let mismatchBranch: string | null = null
  let branchWarningVersion = 0
  let checkoutInProgress = false
  let checkoutWarningVersion: number | null = null
  let dirtyWarningThreadId: string | null = null
  let lastBreakdown: ContextBreakdown | null = null
  // Model the last estimate was computed for. The context-fit warning quotes a
  // window and a model name together, so it must not pair a fresh selection with
  // the previous model's window while the new estimate is still in flight.
  let breakdownModel: string | null = null
  // Rates for every model outside the static cloud catalog — OpenRouter routes
  // and extra providers alike — keyed by model selection. Resolved in the main
  // process (see model-pricing-store.ts) so the footer and the usage ledger
  // price an identical thread identically.
  let modelPricing: ModelPricingMap = {}
  function refreshModelPricing(): void {
    // Best-effort: a missing/failed pricing map just leaves the footer cost
    // resting on the static cloud catalog, so never let it throw.
    try {
      void api.settings
        .modelPricing()
        .then((pricing) => {
          modelPricing = pricing
          updateFooter()
        })
        .catch(() => {})
    } catch {
      /* ignore */
    }
  }

  function getActiveThreadId(): string | null {
    return store.getState().activeThreadId
  }
  function isRunning(): boolean {
    const t = getActiveThread(store)
    return t?.status === 'running'
  }

  let activeComposerThreadId = getActiveThreadId()

  // Drafts persist the *expanded* text: a chip's content survives a thread
  // switch or restart as plain text (the chip itself is composer-only state).
  function persistComposerDraft(): void {
    const id = activeComposerThreadId
    if (!id) return
    setThreadDraftPrompt(store, id, composer.expandedValue())
  }

  /**
   * Drop every composer attachment and its chip.
   *
   * Called on send, and on a thread switch (after the outgoing thread's chips
   * are stashed). An attachment is bound to the thread that was active when it
   * was attached — a dropped archive or video is already stored under that
   * thread's `blobs/media/` — so carrying the chip to another thread would
   * record a path into a directory the receiving thread does not own, and which
   * disappears if the original thread is deleted. Draft chips are restored when
   * switching *back* to the attaching thread (see `draftAttachmentsByThread`).
   */
  function clearAttachments(): void {
    attachedFiles = []
    attachedImages = []
    attachedVideos = []
    attachedArchives = []
    attachedThreads = []
    attachedShells = []
    clear(chips)
    hideImageCompatibilityWarning()
  }

  /**
   * Unsent composer chips, keyed by the attaching thread. Session-only: images
   * are data-URLs and archives/videos already live under that thread's media
   * dir, so we do not write them into `draftPrompt` / thread meta.
   */
  type DraftAttachments = {
    files: { path: string; content: string }[]
    images: AttachedImage[]
    videos: VideoAttachmentRef[]
    archives: ArchiveAttachmentRef[]
    threads: AttachedThreadRef[]
    shells: AttachedShellRef[]
    /** Expanded draft text with U+FFFC slots retained only for thread chips. */
    threadDraftValue: string | null
  }

  const draftAttachmentsByThread = new Map<string, DraftAttachments>()
  // Even before a chip exists, a file picker, drop or clipboard read can be
  // attaching to this composer. Conservatively retain blanks during intake.
  let pendingAttachmentIntake = 0
  async function whileAttaching<T>(work: () => Promise<T>): Promise<T> {
    pendingAttachmentIntake += 1
    try {
      return await work()
    } finally {
      pendingAttachmentIntake -= 1
    }
  }

  const stopWatchingSessionDrafts = watchSessionThreadDrafts(store, (threadId) => {
    const active = threadId === activeComposerThreadId
    if (active && composer.expandedValue() !== '') return true
    const draft = active ? snapshotDraftAttachments() : draftAttachmentsByThread.get(threadId)
    return (
      pendingAttachmentIntake > 0 ||
      recordingChips.childElementCount > 0 ||
      (draft !== undefined &&
        [draft.files, draft.images, draft.videos, draft.archives, draft.threads, draft.shells].some(
          (items) => items.length > 0,
        ))
    )
  })

  function emptyDraftAttachments(): DraftAttachments {
    return {
      files: [],
      images: [],
      videos: [],
      archives: [],
      threads: [],
      shells: [],
      threadDraftValue: null,
    }
  }

  function snapshotDraftAttachments(): DraftAttachments {
    const threads = attachedThreads.map((thread) => ({ ...thread }))
    return {
      files: attachedFiles.map((file) => ({ ...file })),
      images: attachedImages.map((image) => ({ ...image })),
      videos: attachedVideos.map((video) => ({ ...video })),
      archives: attachedArchives.map((archive) => ({ ...archive })),
      threads,
      shells: attachedShells.map((shell) => ({ ...shell })),
      threadDraftValue: threads.length > 0 ? composer.draftValue() : null,
    }
  }

  function draftFingerprint(text: string, attachments: DraftAttachments): string {
    return JSON.stringify([
      text,
      attachments.files,
      attachments.images.map((image) => [image.dataUrl, image.mimeType, image.detail ?? 'auto']),
      attachments.videos,
      attachments.archives,
      attachments.threads,
      attachments.shells,
    ])
  }

  function stashDraftAttachments(threadId: string): void {
    const snapshot = snapshotDraftAttachments()
    const empty =
      snapshot.files.length === 0 &&
      snapshot.images.length === 0 &&
      snapshot.videos.length === 0 &&
      snapshot.archives.length === 0 &&
      snapshot.threads.length === 0 &&
      snapshot.shells.length === 0
    if (empty) {
      draftAttachmentsByThread.delete(threadId)
      return
    }
    draftAttachmentsByThread.set(threadId, snapshot)
  }

  function restoreDraftAttachments(threadId: string): void {
    const snapshot = draftAttachmentsByThread.get(threadId)
    if (!snapshot) return
    for (const file of snapshot.files) addChip(file)
    for (const image of snapshot.images) {
      addImageChip(image.dataUrl, image.mimeType, image.detail ?? 'auto')
    }
    for (const video of snapshot.videos) renderVideoChip(video)
    for (const archive of snapshot.archives) renderArchiveChip(archive)
    for (const thread of snapshot.threads) addThreadChip(thread)
    for (const shell of snapshot.shells) addShellChip(shell)
    // `draftPrompt` expands paste blocks and omits thread references. Once the
    // thread chips exist again, rebind them to their remembered sentence slots.
    if (snapshot.threadDraftValue !== null) composer.value = snapshot.threadDraftValue
  }

  /**
   * Keep an async store result with the composer that started it. Comparing
   * against `activeComposerThreadId` (rather than the store's active pointer)
   * also covers the small interval before a thread-change event has synced the
   * DOM: the next sync will stash the newly rendered chip with that composer.
   */
  function placeStoredVideo(threadId: string, ref: VideoAttachmentRef): void {
    if (activeComposerThreadId === threadId) {
      renderVideoChip(ref)
      return
    }
    const snapshot = draftAttachmentsByThread.get(threadId) ?? emptyDraftAttachments()
    if (snapshot.videos.some((video) => video.path === ref.path)) return
    snapshot.videos.push({ ...ref })
    draftAttachmentsByThread.set(threadId, snapshot)
  }

  function placeStoredArchive(threadId: string, ref: ArchiveAttachmentRef): void {
    if (activeComposerThreadId === threadId) {
      renderArchiveChip(ref)
      return
    }
    const snapshot = draftAttachmentsByThread.get(threadId) ?? emptyDraftAttachments()
    if (snapshot.archives.some((archive) => archive.path === ref.path)) return
    snapshot.archives.push({ ...ref })
    draftAttachmentsByThread.set(threadId, snapshot)
  }

  function placeStoredShell(threadId: string, ref: AttachedShellRef): void {
    if (activeComposerThreadId === threadId) {
      addShellChip(ref)
      return
    }
    const snapshot = draftAttachmentsByThread.get(threadId) ?? emptyDraftAttachments()
    if (snapshot.shells.some((shell) => shell.tabId === ref.tabId)) return
    snapshot.shells.push({ ...ref })
    draftAttachmentsByThread.set(threadId, snapshot)
  }

  function placeStoredThread(threadId: string, ref: AttachedThreadRef): void {
    if (activeComposerThreadId === threadId) {
      addThreadChip(ref)
      return
    }
    const snapshot = draftAttachmentsByThread.get(threadId) ?? emptyDraftAttachments()
    if (snapshot.threads.some((thread) => thread.threadId === ref.threadId)) return
    snapshot.threads.push({ ...ref })
    draftAttachmentsByThread.set(threadId, snapshot)
  }

  function syncComposerThread(): void {
    const id = getActiveThreadId()
    if (id === activeComposerThreadId) return
    if (activeComposerThreadId) {
      setThreadDraftPrompt(store, activeComposerThreadId, composer.expandedValue())
      // Keep chips with the draft on the attaching thread; do not carry them.
      stashDraftAttachments(activeComposerThreadId)
    }
    imageDescriptionSeq++
    selectedDescriptionModel = null
    if (imageDescriptionInProgress) setImageDescriptionBusy(false)
    clearAttachments()
    const thread = getThreadById(store, id)
    composer.value = thread?.draftPrompt ?? ''
    activeComposerThreadId = id
    if (id) restoreDraftAttachments(id)
    hideDirtyWarning()
    updateCheckoutControl()
    // New thread → drop the prior thread's estimate and recompute for this one.
    lastBreakdown = null
    breakdownModel = null
    scheduleContextEstimate(0)
  }

  const draftAutosave = createComposerDraftAutosave({
    getActiveThreadId,
    getValue: () => composer.expandedValue(),
    save: (id, value) => {
      setThreadDraftPrompt(store, id, value)
    },
  })
  composer.el.addEventListener('input', () => {
    scheduleContextEstimate()
    draftAutosave.schedule()
  })

  let stopPendingThreadId: string | null = null
  let stopPendingTimer: ReturnType<typeof setTimeout> | null = null

  function clearStopPending(): void {
    stopPendingThreadId = null
    stopBtn.classList.remove('stop-pending')
    if (stopPendingTimer !== null) clearTimeout(stopPendingTimer)
    stopPendingTimer = null
  }

  /**
   * The target picker follows the thread's container run: shown when there
   * is one, defaulting to the container when the run is the last turn, and
   * held on the thread while the run is still busy.
   */
  function updateTargetPicker(): void {
    if (!containerRunMounted) return
    if (!containerRunsEnabled) {
      targetSelect.hidden = true
      return
    }
    const target = containerRun.followUpTarget()
    targetSelect.hidden = !target.available
    if (!target.available) return
    // A live run takes a follow-up for its next turn (R5 step 3).
    targetContainer.textContent = target.live ? 'To the running container' : 'To container'
    const key = `${getActiveThreadId() ?? ''}\u0000${target.runtimeId ?? ''}\u0000${target.live ? 'live' : 'settled'}`
    if (key !== targetDefaultKey) {
      targetDefaultKey = key
      targetSelect.value = target.defaultToContainer ? 'container' : 'thread'
    }
  }

  function updateState(): void {
    const running = isRunning()
    const id = getActiveThreadId()
    const preparingCheckout = id !== null && checkoutPreparations.has(id)
    submitBtn.disabled =
      imageDescriptionInProgress ||
      preparingCheckout ||
      (id !== null && isThreadSubmitting(store, id))
    stopBtn.hidden = !running
    updateTargetPicker()
    submitBtn.textContent = running ? 'Queue' : 'Send'
    submitBtn.setAttribute(
      'aria-label',
      preparingCheckout ? 'Preparing checkout' : running ? 'Queue message' : 'Send message',
    )
    setTooltip(submitBtn, preparingCheckout ? 'Preparing the checkout for this thread…' : null)
    // Not styling — the demo autoplay driver and the e2e specs read this class
    // off `.submit-btn` to tell a run in flight from a finished one.
    submitBtn.classList.toggle('with-stop', running)
    composer.el.classList.toggle('with-stop', running)
    if (!running || stopPendingThreadId !== getActiveThreadId()) clearStopPending()
  }

  const handleStopShortcut = (
    key: 'Escape' | 'Enter',
    target: EventTarget | null = null,
  ): boolean => {
    const id = getActiveThreadId()
    const thread = getActiveThread(store)
    if (!id || thread?.status !== 'running') {
      clearStopPending()
      return false
    }
    // Escape and Enter typed into another editor (the terminal, Monaco, a
    // settings field) belong to it: `Esc :wq Enter` in vim must not stop the run.
    if (isTypingTarget(target) && !(target instanceof Node && root.contains(target))) {
      clearStopPending()
      return false
    }

    if (stopPendingThreadId === id) {
      clearStopPending()
      void api.agent.abort(id)
      return true
    }

    if (key === 'Escape') {
      stopPendingThreadId = id
      stopBtn.classList.add('stop-pending')
      // An armed stop is a two-key gesture, not a standing state: it lapses.
      stopPendingTimer = setTimeout(clearStopPending, STOP_PENDING_TIMEOUT_MS)
      return true
    }

    return false
  }
  // Any other key between Escape and Enter means the user moved on; the Enter
  // that ends whatever they typed next must not stop the run.
  const disarmStopOnOtherKey = (e: KeyboardEvent): void => {
    if (stopPendingThreadId === null || STOP_SHORTCUT_PASSTHROUGH_KEYS.has(e.key)) return
    clearStopPending()
  }
  document.addEventListener('keydown', disarmStopOnOtherKey, true)

  function updateBranchMismatchActions(): void {
    checkoutBranchBtn.disabled = checkoutInProgress
    checkoutBranchBtn.textContent = checkoutInProgress ? 'Checking out...' : 'Check out'
    continueBranchBtn.disabled = checkoutInProgress
  }

  function showBranchMismatch(branch: string): void {
    branchWarningVersion++
    mismatchBranch = branch
    branchWarning.hidden = false
    branchWarningText.textContent = threadGitBranchMismatchMessage(branch)
    branchWarningText.title = threadGitBranchMismatchMessage(branch)
    updateBranchMismatchActions()
  }

  function hideBranchMismatch(): void {
    branchWarningVersion++
    mismatchBranch = null
    checkoutInProgress = false
    checkoutWarningVersion = null
    branchWarning.hidden = true
    branchWarningText.title = ''
    updateBranchMismatchActions()
  }

  function showDirtyWarning(threadId: string): void {
    dirtyWarningThreadId = threadId
    dirtyWarning.hidden = false
  }

  function hideDirtyWarning(): void {
    dirtyWarningThreadId = null
    dirtyWarning.hidden = true
  }

  function updateQueueIndicator(): void {
    const thread = store.getState().threads.find((t) => t.id === getActiveThreadId())
    const count = thread?.pendingMessages?.length ?? 0
    if (count === 0) {
      queueIndicator.hidden = true
      queueIndicator.textContent = ''
      return
    }
    queueIndicator.hidden = false
    queueIndicator.textContent = count === 1 ? '1 queued' : `${String(count)} queued`
  }

  /**
   * The pre-send estimate, only while it describes the model the footer shows.
   * The dynamic-default resolver swaps a blank thread's model without going
   * through the picker, so an estimate made for `auto:*` can outlive it — and
   * for an ACP route it would draw an empty ring quoting Copse-native figures.
   */
  function currentBreakdown(): ContextBreakdown | null {
    return breakdownModel === footerChatModel() ? lastBreakdown : null
  }

  /** The one-line usage detail (tooltip fallback) and the usage rows for the wheel hover. */
  function usageViews(): {
    detail: string
    tooltip: FooterUsageTooltipModel
  } | null {
    const thread = getActiveThread(store)
    if (!thread) return null
    // Price against the concrete footer model so cost matches what the run uses.
    const model = footerChatModel()
    const display = resolveFooterUsage({
      measured: thread.usage,
      running: thread.status === 'running',
      messages: thread.messages,
      contextSnapshot: thread.contextSnapshot,
      breakdown: currentBreakdown(),
    })
    if (!display) return null
    // #1483 moved footer pricing onto the persisted catalog snapshot; all three
    // views price from that same map.
    const priced = { model, measuredUsage: thread.usage, pricing: modelPricing }
    const tooltip = buildFooterUsageTooltip(display, { ...priced, messages: thread.messages })
    return {
      detail: formatFooterUsageDetail(display, priced),
      tooltip,
    }
  }

  /**
   * Warn when the thread has outgrown (or nearly outgrown) the model chosen for
   * it. Silent until an estimate for the *current* model lands, so a model the
   * user just picked is never described with the previous model's window.
   */
  function updateContextFitWarning(): void {
    const model = footerChatModel()
    const advice = contextFitAdvice(currentBreakdown(), {
      modelLabel: modelDisplayLabel(model),
      lmStudioModel: isLocalModel(model),
    })
    if (!advice) {
      contextFitWarning.hidden = true
      return
    }
    contextFitText.textContent = advice.message
    contextFitWarning.classList.toggle('is-over', advice.level === 'over')
    contextFitWarning.hidden = false
  }

  // What the classifiers did for the active thread. It lives in the thread's
  // decision log in main, so it is fetched over IPC — only when something that
  // can add a classifier call has moved (the thread, its status, a new message,
  // or a new tool call on the last one), never per streamed chunk. Some calls
  // land with no such event: the shell-tier shadow check is fire-and-forget and
  // records after its answer arrives, so the hover also re-reads when it opens.
  let classifierUse: ThreadClassifierUse | null = null
  let classifierUseKey = ''
  // Which project's thread the figures belong to; thread ids alone are not unique across projects.
  let classifierUseOwner: string | null = null
  let classifierUseSeq = 0
  let classifierUseInFlight = false
  // Whether the pending read was started by the hover itself. One that was not
  // can have missed a call recorded since, so a hover during it asks again once
  // it settles; one that was already covers what the hover wants.
  let classifierUseInFlightForced = false
  let classifierUseRereadQueued = false

  function refreshClassifierUse(thread: Thread | undefined, force = false): void {
    const projectId = store.getState().activeProjectId
    if (!thread || projectId === null) {
      classifierUse = null
      classifierUseKey = ''
      classifierUseOwner = null
      classifierUseSeq++
      // Whatever was pending is superseded and will not clear the flag itself.
      classifierUseInFlight = false
      classifierUseRereadQueued = false
      return
    }
    const last = thread.messages.at(-1)
    const key = `${projectId}:${thread.id}:${thread.status}:${String(thread.messages.length)}:${String(last?.toolCalls.length ?? 0)}`
    if (force && classifierUseInFlight) {
      if (!classifierUseInFlightForced) classifierUseRereadQueued = true
      return
    }
    if (!force && key === classifierUseKey) return
    // Another thread's figures must not show while this one's are in flight.
    const owner = `${projectId}:${thread.id}`
    if (owner !== classifierUseOwner) classifierUse = null
    classifierUseOwner = owner
    classifierUseKey = key
    const seq = ++classifierUseSeq
    classifierUseInFlight = true
    classifierUseInFlightForced = force
    classifierUseRereadQueued = false
    // A hover that arrived during this read asks once more, after it has painted.
    const settle = (): void => {
      classifierUseInFlight = false
      if (!classifierUseRereadQueued) return
      classifierUseRereadQueued = false
      refreshClassifierUse(getActiveThread(store), true)
    }
    api.usage.getThreadClassifierUse(projectId, thread.id).then(
      (use) => {
        // A newer fetch (or a thread switch) has superseded this answer, and the
        // flag now belongs to that newer fetch.
        if (seq !== classifierUseSeq) return
        // A re-read that finds the same figures must not repaint: a repaint drops
        // the wheel's tabindex, which blurs it and closes a keyboard-opened hover.
        // A thread that asked no classifier shows nothing, the same as before the
        // answer arrived, so that answer needs no repaint either.
        const next = use.calls > 0 ? use : null
        if (JSON.stringify(next) !== JSON.stringify(classifierUse)) {
          classifierUse = next
          updateFooter()
        }
        settle()
      },
      () => {
        if (seq === classifierUseSeq) settle()
      },
    )
  }

  const rereadClassifierUse = (): void => {
    refreshClassifierUse(getActiveThread(store), true)
  }
  contextWheel.root.addEventListener('mouseenter', rereadClassifierUse)
  contextWheel.root.addEventListener('focusin', rereadClassifierUse)

  function updateFooter(): void {
    const thread = getActiveThread(store)
    const running = thread?.status === 'running'
    const acpContext = isAcpModel(footerChatModel())
    const breakdown = currentBreakdown()
    // The model moved under a standing estimate without a re-estimate (the
    // dynamic-default resolver): refresh it, which for ACP drops it instead.
    if (lastBreakdown && !breakdown) scheduleContextEstimate(0)
    const usage = usageViews()
    refreshClassifierUse(thread)
    const snapshot = thread?.contextSnapshot
    const snapshotUsable =
      !!snapshot && snapshot.conversationBudget > 0 && snapshot.fillRatio > 0.01
    const draftNonEmpty =
      composer.value.trim().length > 0 ||
      attachedFiles.length > 0 ||
      attachedImages.length > 0 ||
      attachedVideos.length > 0 ||
      attachedArchives.length > 0 ||
      attachedThreads.length > 0 ||
      attachedShells.length > 0
    // Show the pre-send breakdown while composing (or on fresh threads with no live
    // snapshot); keep the measured live snapshot once a run has produced one.
    const showBreakdown =
      !acpContext &&
      !running &&
      !!breakdown &&
      breakdown.totalTokens > 0 &&
      (!snapshotUsable || draftNonEmpty)
    // Always forward the estimated breakdown so already-run primary chats keep
    // the context-window breakdown on hover; `breakdownRing` controls whether it
    // also replaces the live snapshot fill (pre-send / fresh threads). While the
    // agent is running we suppress it — the live snapshot is the authoritative
    // source then, and subagent/remote windows never produce a breakdown here.
    const hoverBreakdown = !running && !acpContext ? breakdown : null
    contextWheel.update(snapshot, running, {
      usageLine: usage?.detail ?? null,
      usage: usage?.tooltip ?? null,
      classifierUse,
      breakdown: hoverBreakdown,
      breakdownRing: showBreakdown,
      snapshotSource:
        acpContext && snapshot?.source === 'agent-reported' ? 'Reported by the agent' : null,
    })
    footerOverflow?.update()
    updateContextFitWarning()
    updateCheckoutControl()
    updateState()
    updateQueueIndicator()
  }

  let estimateTimer: ReturnType<typeof setTimeout> | null = null
  let estimateSeq = 0
  /** The request awaiting main's reply; superseded once `estimateSeq` moves on. */
  let estimateInFlight: number | null = null
  let estimateEnabled = true

  /** The wheel is busy while an estimate is scheduled or its reply is still due. */
  function syncEstimateBusy(): void {
    contextWheel.setEstimating(estimateTimer !== null || estimateInFlight === estimateSeq)
  }

  function stopContextEstimates(): void {
    estimateEnabled = false
    estimateSeq++
    if (estimateTimer !== null) {
      clearTimeout(estimateTimer)
      estimateTimer = null
    }
    syncEstimateBusy()
  }

  /** Skills and agents as one `/name` namespace; skills win a collision. */
  function currentInvocables(): ReturnType<typeof mergeInvocables> {
    return mergeInvocables(
      skillsCache ?? [],
      (agentsCache ?? []).map((agent) => agent.name),
    )
  }

  function composeEstimatePayload(): string {
    // Expanded so inline paste chips weigh their full content, not one char.
    const rawText = composer.expandedValue().trim()
    const invocation = resolveInvocation(rawText, currentInvocables())
    // Only a skill adds prompt weight here: an agent's body goes to the
    // subagent's own context, not the parent's, so it must not inflate the
    // composer's estimate of this turn.
    const invokedSkills = invocation?.kind === 'skill' ? [invocation.name] : []
    const draftText = buildTextWithAttachments(rawText, attachedFiles, currentShellBlocks(), {
      threadRefs: currentThreadRefs(),
      videoRefs: currentVideoRefs(),
      archiveRefs: currentArchiveRefs(),
    })
    const model = getActiveThread(store)?.model
    return JSON.stringify({
      draftText,
      invokedSkills,
      imageCount: attachedImages.length,
      ...(model !== undefined ? { model } : {}),
    })
  }

  async function runContextEstimate(): Promise<void> {
    try {
      await requestContextEstimate()
    } finally {
      syncEstimateBusy()
    }
  }

  async function requestContextEstimate(): Promise<void> {
    if (!estimateEnabled) return
    // The external agent owns its system prompt, tools, skills, and cache. A
    // Copse-native estimate would describe the wrong prompt; wait for ACP's
    // authoritative `usage_update` instead. Invalidate any estimate still in
    // flight for the previous model too, or it lands after the switch and the
    // wheel shows an empty ring whose hover quotes the native figures.
    if (isAcpModel(footerChatModel())) {
      estimateSeq++
      if (lastBreakdown !== null) {
        lastBreakdown = null
        breakdownModel = null
        updateFooter()
      }
      return
    }
    const id = getActiveThreadId()
    if (!id) {
      estimateSeq++
      if (lastBreakdown !== null) {
        lastBreakdown = null
        breakdownModel = null
        updateFooter()
      }
      return
    }
    const projectId = store.getState().activeProjectId
    if (!projectId) return
    const seq = ++estimateSeq
    const estimatedModel = footerChatModel()
    const payload = composeEstimatePayload()
    let breakdown: ContextBreakdown
    estimateInFlight = seq
    try {
      breakdown = await api.agent.estimateContext(projectId, id, payload)
    } catch {
      return
    } finally {
      if (estimateInFlight === seq) estimateInFlight = null
    }
    // Drop results that arrived after a newer request or a thread switch.
    if (seq !== estimateSeq || getActiveThreadId() !== id) return
    lastBreakdown = breakdown
    breakdownModel = estimatedModel
    updateFooter()
  }

  function scheduleContextEstimate(delay = 300): void {
    if (!estimateEnabled) return
    if (estimateTimer !== null) clearTimeout(estimateTimer)
    estimateTimer = setTimeout(() => {
      estimateTimer = null
      void runContextEstimate()
    }, delay)
    syncEstimateBusy()
  }

  submitBtn.addEventListener('click', () => {
    void submit()
  })

  checkoutBtn.addEventListener('click', () => {
    if (checkoutPreparations.has(getActiveThreadId() ?? '')) return
    checkoutMenu.hidden = !checkoutMenu.hidden
    checkoutBtn.setAttribute('aria-expanded', String(!checkoutMenu.hidden))
  })
  sharedCheckoutBtn.addEventListener('click', () => {
    selectCheckout('shared')
  })
  isolatedCheckoutBtn.addEventListener('click', () => {
    selectCheckout('worktree')
  })
  checkoutRetryBtn.addEventListener('click', () => {
    void submit()
  })
  const closeCheckoutMenu = (event: MouseEvent): void => {
    if (
      checkoutMenu.hidden ||
      checkoutHost.contains(event.target instanceof Node ? event.target : null)
    )
      return
    checkoutMenu.hidden = true
    checkoutBtn.setAttribute('aria-expanded', 'false')
  }
  document.addEventListener('click', closeCheckoutMenu)

  stopBtn.addEventListener('click', () => {
    const id = getActiveThreadId()
    if (id) void api.agent.abort(id)
  })

  checkoutBranchBtn.addEventListener('click', () => {
    if (!mismatchBranch || checkoutInProgress) return
    const { activeProjectId, activeThreadId } = store.getState()
    if (!activeProjectId || !activeThreadId) return
    const branch = mismatchBranch
    checkoutInProgress = true
    showBranchMismatch(branch)
    const warningVersion = branchWarningVersion
    checkoutWarningVersion = warningVersion
    const finishCheckout = (): boolean => {
      if (
        checkoutWarningVersion !== warningVersion ||
        store.getState().activeProjectId !== activeProjectId ||
        getActiveThreadId() !== activeThreadId ||
        activeComposerThreadId !== activeThreadId
      )
        return false
      checkoutWarningVersion = null
      checkoutInProgress = false
      // A replacement warning still needs its completed operation's busy state cleared.
      updateBranchMismatchActions()
      return branchWarningVersion === warningVersion
    }

    void api.git
      .checkoutBranch(activeProjectId, activeThreadId, branch)
      .then(() => {
        if (finishCheckout()) {
          hideBranchMismatch()
          showToast(`Checked out ${branch}`)
        }
        store.emit('git_branch_changed')
      })
      .catch((error: unknown) => {
        if (!finishCheckout()) return
        showBranchMismatch(branch)
        showErrorToast(`Failed to check out ${branch}`, error)
      })
  })

  // Rebind the thread to the checked-out branch and send the message that was
  // held back by the mismatch guard. Re-reads HEAD rather than trusting the
  // branch we warned about — the user may have switched again since.
  continueBranchBtn.addEventListener('click', () => {
    if (!mismatchBranch || checkoutInProgress) return
    const id = getActiveThreadId()
    if (!id) return
    const projectId = store.getState().activeProjectId
    if (!projectId) return
    // The request belongs to this warning and draft, even if navigation returns here.
    const warningVersion = branchWarningVersion
    const draftKey = draftFingerprint(composer.expandedValue(), snapshotDraftAttachments())
    const isCurrent = (): boolean =>
      branchWarningVersion === warningVersion &&
      store.getState().activeProjectId === projectId &&
      getActiveThreadId() === id &&
      activeComposerThreadId === id &&
      draftFingerprint(composer.expandedValue(), snapshotDraftAttachments()) === draftKey
    void api.git
      .branchStatus(projectId, id)
      .then(({ currentBranch }) => {
        if (!isCurrent()) return
        if (syncThreadGitBranchIfChanged(store, id, currentBranch)) {
          store.emit('git_branch_changed')
        }
        hideBranchMismatch()
        void submit()
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return
        showErrorToast('Failed to read the current branch', error)
      })
  })

  // Switch this (still-blank) thread to an isolated worktree and send: the
  // worktree starts clean from the current commit, so the dirty shared
  // checkout is no longer in the loop.
  useWorktreeBtn.addEventListener('click', () => {
    const id = dirtyWarningThreadId
    if (!id) return
    dirtyWarningAcknowledged.add(id)
    hideDirtyWarning()
    selectCheckout('worktree')
    void submit()
  })

  sendDirtyAnywayBtn.addEventListener('click', () => {
    const id = dirtyWarningThreadId
    if (!id) return
    dirtyWarningAcknowledged.add(id)
    hideDirtyWarning()
    void submit()
  })

  function isAutocompletePickerOpen(): boolean {
    return root.querySelector('.mention-picker:not([hidden])') !== null
  }

  // Complete a pending stop before the composer sees Enter. The first Escape
  // continues to the document shortcut handler, which gives dialogs priority.
  root.addEventListener(
    'keydown',
    (e) => {
      if (e.isComposing || stopPendingThreadId === null) return
      if (e.key !== 'Escape' && e.key !== 'Enter') return
      if (handleStopShortcut(e.key, e.target)) {
        e.preventDefault()
        e.stopPropagation()
      }
    },
    true,
  )

  function acceptNextStep(hint: string): void {
    composer.value = hint
    nextStepHint.clear()
    updateComposerPlaceholder()
    composer.focus()
    composer.el.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const clientActionOffers = mountClientActionOffers(
    api,
    () => {
      const { activeProjectId, activeThreadId } = store.getState()
      if (
        !activeProjectId ||
        !activeThreadId ||
        imageDescriptionInProgress ||
        isThreadSubmitting(store, activeThreadId) ||
        composer.value.trim() ||
        attachedFiles.length +
          attachedImages.length +
          attachedVideos.length +
          attachedArchives.length +
          attachedThreads.length +
          attachedShells.length >
          0 ||
        document.querySelector('dialog[open]') ||
        isAutocompletePickerOpen()
      )
        return null
      const thread = getThreadById(store, activeThreadId)
      const exchange = lastExchange(store, activeThreadId)
      if (!thread || thread.status !== 'idle' || !exchange) return null
      const hint = nextStepHint.current()
      const actions: OfferedClientAction[] =
        hint === null
          ? []
          : [
              {
                id: 'next-step',
                label: hint,
                kind: 'next-step',
                run: (): void => {
                  acceptNextStep(hint)
                  void submit()
                },
              },
            ]
      actions.push(...followUps.available())
      return {
        projectId: activeProjectId,
        threadId: activeThreadId,
        turnKey: exchange.turnKey,
        actions,
      }
    },
    root,
  )
  refreshClientActions = clientActionOffers.refresh
  composer.el.addEventListener('input', refreshClientActions)
  const stopClientActions = [
    store.select(activeProjectThreadOf, refreshClientActions, sameProjectThreadBesidesDraft),
    store.on('thread_status_changed', refreshClientActions),
  ]

  let sendNowChordAt = 0
  composer.el.addEventListener('keydown', (e) => {
    if (e.isComposing) return
    const control = e.ctrlKey || e.metaKey
    const chord =
      control &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === 's' &&
      sendNowChordAt > 0 &&
      Date.now() - sendNowChordAt < 1_500
    sendNowChordAt =
      control && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'x' ? Date.now() : 0
    if (chord || (control && e.key === 'Enter' && !e.altKey && !e.shiftKey)) {
      e.preventDefault()
      void submit(true)
      return
    }
    // Tab accepts the offered next step into an empty composer. Plain Tab only
    // — modified Tabs keep their meanings (Ctrl+Tab switches threads) — and a
    // visible mention/skill picker keeps its own Tab-to-accept.
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const hint = nextStepHint.current()
      if (hint !== null && !composer.value.trim() && !isAutocompletePickerOpen()) {
        e.preventDefault()
        acceptNextStep(hint)
        return
      }
    }
    if (e.key !== 'Enter' || e.shiftKey) return
    if (isAutocompletePickerOpen()) return
    e.preventDefault()
    void submit()
  })

  /** Whether the prompt was recorded (sent, or queued behind a running turn). */
  async function submit(sendNow = false): Promise<boolean> {
    const id = getActiveThreadId()
    if (!id || imageDescriptionInProgress || !beginThreadSubmission(store, id)) return false
    updateState()
    let recorded = false
    try {
      recorded = await performSubmit(id, sendNow)
    } catch (error) {
      console.error('Could not send prompt', { threadId: id, error })
      checkoutErrors.set(id, error instanceof Error ? error.message : 'Could not send message')
    } finally {
      endThreadSubmission(store, id)
      updateState()
      updateCheckoutControl()
    }
    return recorded
  }

  async function performSubmit(id: string, sendNow: boolean): Promise<boolean> {
    perfMark('ttft:composer-submit')
    followUps.clearSuggestions()
    nextStepHint.clear()
    updateComposerPlaceholder()
    // Visible text keeps chips as single placeholder chars for the transcript.
    // The agent-facing text expands pasted blocks and restores each referenced
    // thread's label at its sentence position; structured refs still carry IDs.
    const visibleText = composer.value.trim()
    const draftText = composer.expandedValue()
    const rawText = draftText.trim()
    const draftAttachments = snapshotDraftAttachments()
    const draftKey = draftFingerprint(draftText, draftAttachments)
    const {
      files: attachedFiles,
      images: attachedImages,
      videos: attachedVideos,
      archives: attachedArchives,
      threads: attachedThreads,
      shells: attachedShells,
    } = draftAttachments
    const inlineChips = composer
      .getInlineChips()
      .map((chip) =>
        chip.kind === 'paste'
          ? { kind: 'paste' as const, block: { ...chip.block } }
          : { kind: 'thread' as const, thread: { ...chip.thread } },
      )
    const shellBlocks = currentShellBlocks()
    const textAttachments = {
      threadRefs: currentThreadRefs(),
      videoRefs: currentVideoRefs(),
      archiveRefs: currentArchiveRefs(),
    }
    if (
      !rawText &&
      attachedFiles.length === 0 &&
      attachedImages.length === 0 &&
      attachedVideos.length === 0 &&
      attachedArchives.length === 0 &&
      attachedThreads.length === 0 &&
      attachedShells.length === 0
    ) {
      if (sendNow) {
        const target = getThreadById(store, id)?.pendingMessages?.find(
          (item) => item.autoDispatch !== false,
        )
        if (target) sendQueuedMessageNow(store, api, id, target.messageId)
      }
      return false
    }
    const projectId = store.getState().activeProjectId
    const thread = getThreadById(store, id)
    if (!projectId || !thread) return false
    const choice = checkoutChoice(id)
    const model = thread.model ?? store.getState().settings?.model
    // A follow-up to the container (A14): the running guest's next turn, or a
    // continuation run once it has ended, not a turn of the thread's own
    // agent. Prose only — the guest gets no attachments.
    if (!targetSelect.hidden && targetSelect.value === 'container') {
      if (!rawText) return false
      const started = await containerRun.followUp(rawText)
      if (started) updateState()
      return started
    }
    const requiresCheckoutPreparation = thread.messages.length === 0 && !thread.worktreeChoice
    // The footer refresh is supplementary and may still be loading. Capture this
    // owner's branch decision now and observe errors even on early-return paths;
    // checkout awaits it before moving HEAD or creating a worktree.
    const baseBranchResult = requiresCheckoutPreparation
      ? Promise.allSettled([branchControl.resolveBaseBranch(projectId, id)])
      : null
    // Start workspace-scoped lookups while this submission still owns the
    // visible project. allSettled also observes failures on early-return paths.
    const invocationSources = Promise.allSettled([api.skills.list(), api.agents.list()])
    if (attachedImages.length > 0) {
      const incompatibility = await incompatibleImageModel()
      if (incompatibility) {
        if (getActiveThreadId() === id) await refreshImageCompatibilityWarning()
        return false
      }
    }
    // A genuinely new thread has no branch contract to validate yet. Its
    // checkout transaction is authoritative and returns the branch it binds, so
    // skip both pre-transaction Git reads. A legacy blank thread may already
    // carry gitBranch: validate that contract, but still read prompt state after
    // checkout because the transaction can move HEAD. Established threads cannot
    // move checkout here, so start their two independent Git reads together.
    const prefetchedGitState = requiresCheckoutPreparation
      ? null
      : await Promise.allSettled([
          api.git.currentBranch(projectId, id),
          api.git.promptState(projectId, id),
        ])
    const branchResult = prefetchedGitState?.[0]
    if (branchResult?.status === 'rejected') throw branchResult.reason
    const currentBranch =
      requiresCheckoutPreparation && !thread.gitBranch
        ? null
        : branchResult?.status === 'fulfilled'
          ? branchResult.value
          : await api.git.currentBranch(projectId, id)
    const prefetchedPromptState = prefetchedGitState?.[1]
    let preparedPromptState: GitPromptState | undefined
    const threadBranch = thread.gitBranch
    // A deferred thread is isolated too: its worktree is cut from the recorded
    // base when it first writes, so the project checkout's HEAD may move.
    const isolatedWorktree = thread.worktree !== undefined || thread.deferredWorktree !== undefined
    // Worktree threads keep the project checkout on its original branch; the
    // bound `gitBranch` names the isolated checkout, not a required HEAD move.
    if (
      threadBranch &&
      threadGitBranchMismatch(threadBranch, currentBranch, { isolatedWorktree })
    ) {
      if (getActiveThreadId() === id) showBranchMismatch(threadBranch)
      return false
    }
    if (getActiveThreadId() === id) hideBranchMismatch()

    // Before the first message commits a blank thread's checkout (#2503): warn
    // when that commitment would land on the shared checkout while it has
    // uncommitted changes. The shared checkout is the developer's own working
    // copy, so a turn starting on top of it can tangle with or clobber
    // whatever is uncommitted there; an isolated worktree starts clean from
    // the same commit instead, so it never needs this warning. Any later
    // message in the thread — and any thread that already committed a
    // checkout — skips this entirely, and `dirtyWarningAcknowledged` remembers
    // an action for the rest of this thread's first send so a retry (e.g.
    // after a failed checkout) does not re-ask.
    const isBlankSharedCandidate = thread.messages.length === 0 && !thread.worktreeChoice
    if (isBlankSharedCandidate && !dirtyWarningAcknowledged.has(id)) {
      const choice = checkoutChoice(id)
      const effectiveCheckoutMode: 'shared' | 'worktree' =
        choice === 'worktree' ? 'worktree' : choice === 'shared' ? 'shared' : automaticCheckoutMode
      if (effectiveCheckoutMode === 'shared') {
        const state = await api.git.promptState(projectId, id)
        if (state.dirty) {
          // The prompt-state read can outlive a thread switch. Keep a dirty
          // result with the composer that started the submit; otherwise its
          // warning can appear over the new thread and either action can resume
          // the stale prompt against the wrong UI. A clean result needs no UI,
          // so navigation may let that pending send continue.
          if (
            getActiveThreadId() !== id ||
            activeComposerThreadId !== id ||
            store.getState().activeProjectId !== projectId
          )
            return false
          showDirtyWarning(id)
          return false
        }
      }
    }
    hideDirtyWarning()

    // Always re-fetch on submit. The slash picker calls `api.skills.list()` on
    // its own and can show a skill (e.g. built-in `/checkup`) while
    // `skillsCache` is still stale — including `[]` from an earlier empty/failed
    // load, which is truthy and would skip the `??` refetch. Authorizing an
    // invocation against a lagging cache surfaces a false "Unknown skill" toast.
    const [skillsResult, agentsResult] = await invocationSources
    if (skillsResult.status === 'rejected') throw skillsResult.reason
    if (agentsResult.status === 'rejected') throw agentsResult.reason
    const skills = skillsResult.value
    const agents = agentsResult.value.agents
    if (store.getState().activeProjectId === projectId) {
      skillsCache = skills
      agentsCache = agents
    }
    const invocation = resolveInvocation(
      rawText,
      mergeInvocables(
        skills,
        agents.map((agent) => agent.name),
      ),
    )
    const invokedSkills = invocation?.kind === 'skill' ? [invocation.name] : []
    // The agent the turn delegates to. Its presence is what offers the `task`
    // tool for this turn — nothing else can make the parent delegate, because
    // v1 never tells the model which agents exist.
    const invokedAgent = invocation?.kind === 'agent' ? invocation.name : undefined

    const invokedSkill =
      invocation?.kind === 'skill'
        ? skills.find((skill) => skill.name === invocation.name)
        : undefined

    // A leading `/name` that matches neither is a typo, not a message: sending
    // it as prose would silently do the wrong work.
    if (invocation && invocation.kind === null) {
      showToast(`Unknown skill or agent: /${invocation.name}`, { variant: 'error' })
      return false
    }

    // Warn up front when the invoked skill points the agent at external hosts.
    // The setting defaults on, so only an explicit `false` suppresses it.
    if (invokedSkill && invokedSkill.externalLinks.length > 0) {
      const warnEnabled = (await api.settings.get('skillExternalLinkWarnings')) !== false
      if (warnEnabled) {
        showToast(
          `/${invokedSkill.name} references external links: ${invokedSkill.externalLinks.join(', ')}. ` +
            `The agent will ask before fetching, installing, or running code from them.`,
          { variant: 'error', durationMs: 10000 },
        )
      }
    }

    const text =
      invocation && invokedAgent
        ? // The `/name` token is stripped; the rest of the line is the request the
          // parent passes on to the agent. A bare `/name` still needs to say
          // something, or the turn arrives empty.
          invocation.remainder || `Run the ${invokedAgent} agent.`
        : invocation
          ? buildSkillUserText(
              invocation.name,
              invocation.remainder,
              attachedFiles.length > 0 ||
                attachedImages.length > 0 ||
                attachedVideos.length > 0 ||
                attachedArchives.length > 0,
            )
          : rawText

    let fullContent: UserContent
    if (attachedImages.length > 0) {
      fullContent = [
        ...attachedImages.map((img) => ({
          type: 'image' as const,
          dataUrl: img.dataUrl,
          // Omitted at 'auto' so an untouched attachment sends the same content
          // it always has, and stored history stays free of a redundant field.
          ...(img.detail && img.detail !== 'auto' ? { detail: img.detail } : {}),
        })),
        {
          type: 'text' as const,
          text: buildTextWithAttachments(text, attachedFiles, shellBlocks, textAttachments),
        },
      ]
    } else {
      fullContent = buildTextWithAttachments(text, attachedFiles, shellBlocks, textAttachments)
    }

    // Blank threads commit their checkout decision in main before the renderer
    // records or clears the first message. Allocation/persistence failures are
    // therefore retryable without losing or accidentally dispatching the prompt.
    if (requiresCheckoutPreparation) {
      checkoutErrors.delete(id)
      checkoutPreparations.add(id)
      updateCheckoutControl()
      updateState()
      try {
        const branchDecision = baseBranchResult ? (await baseBranchResult)[0] : undefined
        if (branchDecision?.status === 'rejected') throw branchDecision.reason
        const baseBranch = branchDecision?.status === 'fulfilled' ? branchDecision.value : undefined
        const prepared = await api.agent.prepareCheckout(
          projectId,
          id,
          rawText,
          choice,
          model,
          // The footer picker only names a branch; this is where that selection
          // becomes the worktree's base, or the shared checkout's branch.
          baseBranch,
          // With no selection to send (no listed default, or a detached
          // checkout), the picker is showing the project checkout's branch,
          // so start there — unlike machine-started threads, which main cuts
          // from the fetched default branch.
          'project-branch',
        )
        if (!getThreadById(store, id)) return false
        preparedPromptState = prepared.promptState
        applyPreparedThreadCheckout(store, id, prepared)
      } catch (error) {
        // The failure may be a stale cached default branch (fixed git config,
        // renamed branch); drop the cache so Retry re-reads it.
        await api.agent.resetDefaultBranchCache().catch(() => undefined)
        checkoutErrors.set(id, checkoutErrorMessage(error))
        return false
      } finally {
        checkoutPreparations.delete(id)
        updateCheckoutControl()
        updateState()
      }
    }

    // Read after the checkout transaction, not alongside the branch check: for
    // a blank thread the transaction may have just switched the shared checkout
    // to the picked branch, or cut a worktree from it, and the message records
    // the commit the turn actually starts from — not the HEAD before the move.
    if (prefetchedPromptState?.status === 'rejected') throw prefetchedPromptState.reason
    const promptState =
      preparedPromptState ??
      (prefetchedPromptState?.status === 'fulfilled'
        ? prefetchedPromptState.value
        : await api.git.promptState(projectId, id))

    // Deletion cancels a pending send; navigation does not.
    if (!getThreadById(store, id)) return false
    const priorTodos = thread.todos ?? []
    const workingBrief = nextWorkingBrief(thread.workingBrief, fullContent)
    if (workingBrief && workingBrief !== thread.workingBrief) {
      setThreadWorkingBrief(store, id, workingBrief)
    }
    const payload: AgentRunPayload = {
      content: fullContent,
      invokedSkills,
      ...(invokedAgent !== undefined ? { invokedAgent } : {}),
      priorTodos,
      ...(workingBrief !== undefined ? { workingBrief } : {}),
    }

    // Record the user's message in the conversation and mark the thread running
    // before dispatching to the agent — the controller only adds assistant
    // messages, so without this the user's own prompt never appears.
    // The transcript keeps the typed text verbatim — each positional composer
    // chip stays as a U+FFFC placeholder — while its label/content travels as a
    // structured attachment. Positional attachments lead the array in document
    // order so the renderer can bind each placeholder without putting markers in
    // stored/exported content. Remaining file and media attachments follow in the
    // trailing row.
    const inlineThreadIds = new Set(
      inlineChips.flatMap((chip) => (chip.kind === 'thread' ? [chip.thread.threadId] : [])),
    )
    const attachments: TranscriptAttachment[] = [
      ...inlineChips.flatMap((chip): TranscriptAttachment[] => {
        if (chip.kind === 'paste') {
          return [
            {
              kind: 'paste',
              label: chip.block.label,
              content: chip.block.content,
              placement: 'inline',
            },
          ]
        }
        return [{ kind: 'thread', label: chip.thread.label, placement: 'inline' }]
      }),
      ...attachedFiles.map((file) => ({
        kind: 'file' as const,
        label: file.path.split('/').pop() ?? file.path,
        content: file.content,
      })),
      // Defensive fallback: a thread reference should always have an inline chip,
      // but retaining an unmatched attachment preserves its agent context.
      ...attachedThreads
        .filter((thread) => !inlineThreadIds.has(thread.threadId))
        .map((thread) => ({
          kind: 'thread' as const,
          label: thread.title || 'Untitled thread',
        })),
      ...attachedShells.map((s) => ({
        kind: 'shell' as const,
        label: s.label,
        content: s.content,
      })),
      ...attachedVideos.map((v) => ({
        kind: 'video' as const,
        label: v.name,
        // Carried so the sent chip can still play the recording after a reload,
        // when the composer's own state is long gone.
        path: v.path,
      })),
      ...attachedArchives.map((a) => ({
        kind: 'archive' as const,
        label: a.name,
        path: a.path,
      })),
    ]
    const imageUrls = attachedImages.map((img) => img.dataUrl)
    const messageId = addMessage(
      store,
      id,
      'user',
      visibleText,
      imageUrls.length ? imageUrls : undefined,
      attachments.length ? attachments : undefined,
      {
        ...(promptState.startingCommit !== null
          ? { startingCommit: promptState.startingCommit }
          : {}),
        dirty: promptState.dirty,
      },
    )
    if (currentBranch) bindThreadGitBranchIfUnset(store, id, currentBranch)
    // Durable record of the attachment: the reference block in this message can
    // be trimmed out of a long conversation, but the tool is gated and described
    // from the thread, so the agent keeps the path for as long as the thread does.
    recordThreadVideos(store, id, attachedVideos)
    recordThreadArchives(store, id, attachedArchives)

    const queued = {
      messageId,
      payload,
      createdAt: Date.now(),
      // Snapshot the selection with the prompt. A later model change while this
      // item waits in the pinned queue should affect the next prompt, not this one.
      model: model ?? DEFAULT_APP_CHAT_MODEL,
    }
    if (getThreadById(store, id)?.status === 'running') {
      enqueueUserMessage(store, id, queued)
      if (sendNow) sendQueuedMessageNow(store, api, id, messageId)
    } else {
      // A typed prompt at idle starts a fresh turn tree (decision 16): late async
      // hooks from an earlier turn now carry a stale epoch and are held, not
      // auto-submitted, into this new turn.
      startHumanTurnTree(store, id)
      dispatchAgentRun(store, api, id, payload, queued)
    }
    // Consume only the submitted draft. A different thread's composer, or a
    // newer edit made while checkout was pending, must survive completion.
    const visible = activeComposerThreadId === id
    const currentDraft = visible
      ? composer.expandedValue()
      : (getThreadById(store, id)?.draftPrompt ?? '')
    const currentAttachments = visible
      ? snapshotDraftAttachments()
      : (draftAttachmentsByThread.get(id) ?? emptyDraftAttachments())
    if (draftFingerprint(currentDraft, currentAttachments) === draftKey) {
      if (visible) {
        composer.clear()
        clearAttachments()
        scheduleContextEstimate(0)
      }
      draftAttachmentsByThread.delete(id)
      setThreadDraftPrompt(store, id, '')
    }
    return true
  }

  function addChip(file: { path: string; content: string }): void {
    attachedFiles.push(file)
    const chip = document.createElement('span')
    chip.className = 'attachment-chip'
    const name = document.createElement('span')
    name.className = 'attachment-chip-label'
    const label = file.path.split('/').pop() ?? file.path
    name.textContent = label
    // The label, not the pill: the pill already holds the close button, and a
    // button inside a role="button" is neither valid nor clickable-apart.
    attachTextExpand(name, file.content, label)
    chip.append(name)
    const remove = document.createElement('button')
    remove.append(closeIcon('ui-icon ui-icon-sm'))
    remove.addEventListener('click', () => {
      attachedFiles = attachedFiles.filter((f) => f.path !== file.path)
      chip.remove()
      scheduleContextEstimate()
    })
    chip.append(remove)
    chips.append(chip)
    scheduleContextEstimate()
  }

  function addThreadChip(ref: AttachedThreadRef): void {
    if (attachedThreads.some((thread) => thread.threadId === ref.threadId)) return
    attachedThreads.push(ref)
    composer.insertThreadChip(
      {
        threadId: ref.threadId,
        label: ref.title || 'Untitled thread',
      },
      () => {
        attachedThreads = attachedThreads.filter((thread) => thread.threadId !== ref.threadId)
        scheduleContextEstimate()
      },
    )
    scheduleContextEstimate()
  }

  function addShellChip(ref: AttachedShellRef): void {
    if (attachedShells.some((s) => s.tabId === ref.tabId)) return
    attachedShells.push(ref)
    const chip = document.createElement('span')
    chip.className = 'attachment-chip shell-chip'
    const title = document.createElement('span')
    title.className = 'attachment-chip-label'
    title.textContent = ref.label
    attachTextExpand(title, ref.content, ref.label)
    chip.append(shellIcon('shell-chip-icon'), title)
    const remove = document.createElement('button')
    remove.append(closeIcon('ui-icon ui-icon-sm'))
    remove.addEventListener('click', () => {
      attachedShells = attachedShells.filter((s) => s.tabId !== ref.tabId)
      chip.remove()
      scheduleContextEstimate()
    })
    chip.append(remove)
    chips.append(chip)
    scheduleContextEstimate()
  }

  /**
   * Store an attached video and show its chip. The store round-trip is what
   * makes this async: the file is written next to the thread first, so the chip
   * only ever represents a video the agent can actually open. A failure (wrong
   * format, too large) surfaces as a toast and attaches nothing.
   */
  function renderVideoChip(ref: VideoAttachmentRef): void {
    if (attachedVideos.some((v) => v.path === ref.path)) return
    attachedVideos.push(ref)

    const chip = document.createElement('span')
    chip.className = 'attachment-chip video-chip'
    const label = document.createElement('span')
    label.className = 'attachment-chip-label'
    label.textContent = ref.name
    // The size is the honest cost signal here: the video costs no context, but
    // it does tell the user (and the agent) how much recording there is to read.
    const meta = document.createElement('span')
    meta.className = 'attachment-chip-meta'
    meta.textContent = formatByteSize(ref.sizeBytes)
    chip.title = `${ref.name} — read as stills by the agent, not sent as video`
    // Label, not the pill: the pill already holds the close button.
    attachVideoExpand(label, api, ref.path, ref.name)
    chip.append(attachmentIcon('video', 'video-chip-icon'), label, meta)
    const remove = document.createElement('button')
    remove.append(closeIcon('ui-icon ui-icon-sm'))
    remove.addEventListener('click', () => {
      attachedVideos = attachedVideos.filter((v) => v.path !== ref.path)
      chip.remove()
      scheduleContextEstimate()
    })
    chip.append(remove)
    chips.append(chip)
    scheduleContextEstimate()
  }

  /**
   * Store an attached video and show its chip. The store round-trip is what
   * makes this async: the file is written next to the thread first, so the chip
   * only ever represents a video the agent can actually open. A failure (wrong
   * format, too large) surfaces as a toast and attaches nothing.
   */
  async function addVideoChip(video: PromptVideoAttachment): Promise<void> {
    const projectId = store.getState().activeProjectId
    const threadId = getActiveThreadId()
    if (!projectId || !threadId) return
    let ref: VideoAttachmentRef
    try {
      ref = await api.video.attach(projectId, threadId, {
        name: video.name,
        mimeType: video.mimeType,
        ...(video.bytes ? { bytes: new Uint8Array(video.bytes) } : {}),
        ...(video.path ? { path: video.path } : {}),
      })
    } catch (err) {
      showErrorToast('Could not attach video', err)
      return
    }
    placeStoredVideo(threadId, ref)
  }

  function renderArchiveChip(ref: ArchiveAttachmentRef): void {
    if (attachedArchives.some((a) => a.path === ref.path)) return
    attachedArchives.push(ref)

    const chip = document.createElement('span')
    chip.className = 'attachment-chip archive-chip'
    const label = document.createElement('span')
    label.className = 'attachment-chip-label'
    label.textContent = ref.name
    // Compressed size, which is what the user recognises from disk. It is not
    // the context cost — the archive costs none until the agent unpacks it and
    // reads something — but it is the honest size of what was attached.
    const meta = document.createElement('span')
    meta.className = 'attachment-chip-meta'
    meta.textContent = formatByteSize(ref.sizeBytes)
    chip.title = `${ref.name} — unpacked and read as files by the agent, not sent as an archive`
    chip.append(attachmentIcon('archive', 'archive-chip-icon'), label, meta)
    const remove = document.createElement('button')
    remove.append(closeIcon('ui-icon ui-icon-sm'))
    remove.addEventListener('click', () => {
      attachedArchives = attachedArchives.filter((a) => a.path !== ref.path)
      chip.remove()
      scheduleContextEstimate()
    })
    chip.append(remove)
    chips.append(chip)
    scheduleContextEstimate()
  }

  async function addArchiveChip(archive: PromptArchiveAttachment): Promise<void> {
    const projectId = store.getState().activeProjectId
    const threadId = getActiveThreadId()
    if (!projectId || !threadId) return
    let ref: ArchiveAttachmentRef
    try {
      ref = await api.archive.attach(projectId, threadId, {
        name: archive.name,
        ...(archive.bytes ? { bytes: new Uint8Array(archive.bytes) } : {}),
        ...(archive.path ? { path: archive.path } : {}),
      })
    } catch (err) {
      showErrorToast('Could not attach archive', err)
      return
    }
    placeStoredArchive(threadId, ref)
  }

  function addImageChip(dataUrl: string, mimeType: string, detail: ImageDetail = 'auto'): void {
    const entry: AttachedImage = { dataUrl, mimeType }
    attachedImages.push(entry)
    const chip = document.createElement('span')
    chip.className = 'attachment-chip image-chip'
    const thumb = document.createElement('img')
    thumb.src = dataUrl
    thumb.width = 40
    thumb.height = 40
    // Same shared lightbox as transcript/roadmap thumbs — openable before send.
    attachImageExpand(thumb, 'Attached image', undefined, undefined, (png) => {
      if (!attachedImages.includes(entry)) return false
      entry.dataUrl = png
      entry.mimeType = 'image/png'
      thumb.src = png
      scheduleContextEstimate()
      return true
    })
    const remove = document.createElement('button')
    remove.append(closeIcon('ui-icon ui-icon-sm'))
    remove.addEventListener('click', () => {
      attachedImages = attachedImages.filter((i) => i !== entry)
      chip.remove()
      void refreshImageCompatibilityWarning()
      scheduleContextEstimate()
    })
    // Fidelity is per image, so it is chosen on the image rather than in
    // Settings: a stack trace in one chip and a frame in the next want
    // opposite answers, and only the person attaching them knows which.
    const applyDetail = (next: ImageDetail): void => {
      entry.detail = next
      chip.dataset['detail'] = next
      chip.title = IMAGE_DETAIL_LABELS[next]
      scheduleContextEstimate()
    }
    applyDetail(detail)
    chip.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      showContextMenu(
        e.clientX,
        e.clientY,
        IMAGE_DETAILS.map((menuDetail) => ({
          // The shared menu has no checked state, so the current choice is
          // marked in the label rather than by changing that component.
          label: `${(entry.detail ?? 'auto') === menuDetail ? '✓ ' : '  '}${IMAGE_DETAIL_LABELS[menuDetail]}`,
          onSelect: (): void => {
            applyDetail(menuDetail)
          },
        })),
      )
    })
    chip.append(thumb, remove)
    chips.append(chip)
    void refreshImageCompatibilityWarning()
    scheduleContextEstimate()
  }

  function readAsDataUrl(blob: Blob): Promise<string> {
    return new Promise((res, rej) => {
      const r = new FileReader()
      r.onload = (): void => {
        res(expectString(r.result))
      }
      r.onerror = rej
      r.readAsDataURL(blob)
    })
  }

  const attachmentHandlers = {
    attachFile: addChip,
    // Text selections (Monaco/terminal) land as inline chips at the caret, so
    // the reference sits inside the sentence the user is writing.
    attachTextBlock: (content: string, label?: string): void => {
      composer.insertPasteChip(content, label)
    },
    // Unlike attachTextBlock, a quote lands as literal editable text so the
    // user can trim or edit it inline before sending, matching how a reply
    // quote behaves everywhere else.
    quoteText: (content: string, reply = ''): void => {
      const quote = formatMarkdownQuote(content)
      const caret = composer.selectionStart
      const prevChar = caret > 0 ? composer.value[caret - 1] : undefined
      const needsLeadingBreak = prevChar !== undefined && prevChar !== '\n'
      composer.insertText(`${needsLeadingBreak ? '\n\n' : ''}${quote}\n\n${reply}`)
      const quoteEnd = composer.selectionStart
      composer.focus()
      composer.setSelectionRange(quoteEnd, quoteEnd)
      composer.el.scrollTop = composer.el.scrollHeight
    },
    sendQuotedReply: async (content: string, reply: string): Promise<boolean> => {
      if (!getActiveThreadId() || imageDescriptionInProgress) return false
      attachmentHandlers.quoteText(content, reply)
      await submit()
      // The normal composer now owns any warning, retry or failed-send recovery.
      return true
    },
    sendMessage: async (content: string): Promise<boolean> => {
      if (!getActiveThreadId() || imageDescriptionInProgress) return false
      composer.value = content
      await submit()
      return true
    },
    sendText: async (content: string): Promise<boolean> => {
      if (!getActiveThreadId() || imageDescriptionInProgress) return false
      // After whatever the user already had in the composer, as plain text: a
      // paste chip would reach the agent fenced as a code block. When the send
      // stops short (a checkout prompt, a branch mismatch) the text stays in the
      // composer for the user to finish, and false says nothing went out yet.
      const end = composer.value.length
      composer.setSelectionRange(end, end)
      composer.insertText(`${composer.value.trim() ? '\n\n' : ''}${content}`)
      return submit()
    },
    attachImage: addImageChip,
    attachVideo: addVideoChip,
    attachArchive: addArchiveChip,
    focusComposer: (): void => {
      requestAnimationFrame(() => {
        composer.focus()
      })
    },
  }
  const unregisterAttachments = registerPromptAttachments(attachmentHandlers)

  let recordingClockTimer: number | null = null
  let recordingClocks: { clock: HTMLElement; startedAt: number }[] = []
  function renderRecordingChips(recordings: readonly ActiveRecording[]): void {
    recordingClocks = []
    recordingChips.replaceChildren(
      ...recordings.map((recording) => {
        const clock = el('span', { class: 'recording-chip-clock' })
        recordingClocks.push({ clock, startedAt: recording.startedAt })
        const stop = el(
          'button',
          { type: 'button', 'aria-label': `Stop recording ${recording.label}` },
          closeIcon('ui-icon ui-icon-sm'),
        )
        stop.addEventListener('click', () => {
          recording.stop()
        })
        const chip = el(
          'span',
          {
            class: 'attachment-chip recording-chip',
            title: `${recording.label} — becomes a video attachment when you stop`,
          },
          el('span', { class: 'recording-dot', 'aria-hidden': 'true' }),
          el('span', { class: 'attachment-chip-label' }, `Recording ${recording.label}`),
          clock,
          stop,
        )
        return chip
      }),
    )
    tickRecordingClocks()
    if (recordings.length > 0 && recordingClockTimer === null) {
      recordingClockTimer = window.setInterval(tickRecordingClocks, 500)
    } else if (recordings.length === 0 && recordingClockTimer !== null) {
      window.clearInterval(recordingClockTimer)
      recordingClockTimer = null
    }
  }
  function tickRecordingClocks(): void {
    const now = performance.now()
    for (const { clock, startedAt } of recordingClocks) {
      clock.textContent = formatRecordingClock(now - startedAt)
    }
  }
  const unsubscribeRecordings = subscribeActiveRecordings(renderRecordingChips)

  attachBtn.addEventListener('click', () => {
    fileInput.click()
  })
  const onFileInputChange = (): void => {
    const files = Array.from(fileInput.files ?? [])
    if (files.length === 0) return
    void whileAttaching(() =>
      attachFiles(
        files,
        attachmentHandlers,
        api,
        store.getState().workspaceRoot,
        getActiveThreadOwner(store),
      ),
    )
    // Reset so re-selecting the same file fires `change` again.
    fileInput.value = ''
  }
  fileInput.addEventListener('change', onFileInputChange)

  const onPaste = (e: ClipboardEvent): void => {
    // Unfocused, the composer still takes an image pasted onto the transcript,
    // but never one meant for another surface: a dialog, an editor, the terminal.
    if (!composer.isFocused() && pasteBelongsElsewhere(e.target)) return
    const items = Array.from(e.clipboardData?.items ?? [])
    const img = items.find((i) => i.type.startsWith('image/'))
    if (img) {
      e.preventDefault()
      if (isUnrenderableImageMime(img.type)) {
        showToast(UNSUPPORTED_IMAGE_MESSAGE, { variant: 'error' })
        return
      }
      const blob = img.getAsFile()
      if (!blob) return
      void whileAttaching(async () => {
        const dataUrl = await readAsDataUrl(blob)
        addImageChip(dataUrl, blob.type)
      })
      return
    }

    if (!composer.isFocused()) return
    const text = e.clipboardData?.getData('text/plain') ?? ''
    if (!isTextBlockAttachment(text)) return
    e.preventDefault()
    composer.insertPasteChip(text)
  }
  document.addEventListener('paste', onPaste)

  const unbindDrop = bindFileDropTarget(
    root,
    () => attachmentHandlers,
    api,
    () => ({
      workspaceRoot: store.getState().workspaceRoot,
      owner: getActiveThreadOwner(store),
    }),
    whileAttaching,
  )

  initMentionPicker({
    input: composer,
    inputBar: root,
    store,
    api,
    onAttach: addChip,
    onAttachImage: addImageChip,
    onAttachThread: addThreadChip,
    onAttachShell: addShellChip,
  })

  let skillsCache: SkillSummary[] | null = null
  let agentsCache: AgentSummary[] | null = null
  const refreshSkillsCache = (): void => {
    void api.skills.list().then(
      (skills) => {
        skillsCache = skills
      },
      () => {
        // Leave null so the next read/refetch is not short-circuited by a
        // sticky empty array (`[]` is truthy for `skillsCache ?? …`).
        skillsCache = null
      },
    )
    void api.agents.list().then(
      (result) => {
        agentsCache = result.agents
      },
      () => {
        agentsCache = null
      },
    )
  }
  refreshSkillsCache()
  // Skills are workspace-scoped; drop the stale list when the workspace changes
  // so inline /skill detection and validation use the new workspace's skills.
  const onSkillsChanged = (): void => {
    skillsCache = null
    agentsCache = null
    refreshSkillsCache()
    scheduleContextEstimate(0)
  }
  const unsubWorkspace = selectActiveWorkspace(store, onSkillsChanged)
  window.addEventListener('copse:skills-changed', onSkillsChanged)

  const skillPicker = initSkillPicker({
    input: composer,
    inputBar: root,
    // Keep the submit-time caches aligned with whatever the picker just showed.
    listInvocables: async () => {
      const [skills, agents] = await Promise.all([api.skills.list(), api.agents.list()])
      skillsCache = skills
      agentsCache = agents.agents
      return [
        ...skills.map((skill) => ({
          name: skill.name,
          ...(skill.plugin ? { plugin: skill.plugin } : {}),
          description: skill.description,
          kind: 'skill' as const,
        })),
        // A name that collides with a skill is dropped by `mergeInvocables`
        // everywhere else, so it must not be offered here either.
        ...agents.agents
          .filter((agent) => !skills.some((skill) => skill.name === agent.name))
          .map((agent) => ({
            name: agent.name,
            description: agent.description ?? '',
            kind: 'agent' as const,
          })),
      ]
    },
  })

  const unsubs = [
    store.select(
      (state) =>
        state.activeThreadId !== null &&
        state.pendingSubmissionThreadIds.includes(state.activeThreadId),
      () => {
        updateState()
      },
    ),
    // Main fires this after `initSkillsRegistry` (including the background
    // rescan on `workspace:set`). Refresh the cache so `/checkup` and friends
    // are visible to context estimates and to a slash picker that is already
    // open while discovery finishes (#2948).
    api.agent.onRefreshContextEstimate(() => {
      skillPicker.refresh()
      refreshSkillsCache()
      scheduleContextEstimate(0)
    }),
    // A Play run's result goes straight to its thread's agent. Only when the
    // thread cannot take it now does it fall back to a chip on that thread's
    // draft, so the output is never lost.
    store.on('code_block_run_finished', (result) => {
      void sendCodeBlockRunResult(store, api, result)
        .catch((error: unknown) => {
          console.error('[code-block-run] Could not send the result:', error)
          return false
        })
        .then((sent) => {
          if (sent) return
          placeStoredShell(result.threadId, result.shell)
          if (result.threadId !== activeComposerThreadId) return
          targetSelect.value = 'thread'
          showToast('Command finished — result attached to your next message.')
        })
    }),
    store.on('thread_reference_attach', placeStoredThread),
    store.on('new_thread_opened', () => {
      // Refresh provider-reported context windows for the new chat, then re-estimate
      // once the caches are cleared so the footer reflects the current model limit.
      void api.agent.refreshModelContext().finally(() => {
        scheduleContextEstimate(0)
      })
    }),
    store.on('composer_draft_flush', persistComposerDraft),
    // A scheduled automation consumes the draft it was created with, clearing
    // it once the prompt is dispatched (controller/automations.ts).
    // `syncComposerThread` only reads `draftPrompt` on a thread *switch*, so
    // without this the already-sent prompt stays sitting in the composer of the
    // thread the user is watching — one Enter away from sending it twice.
    // Echoes of the composer's own autosave compare equal and are ignored.
    store.on('thread_draft_changed', (tid) => {
      if (tid !== activeComposerThreadId) return
      const draft = getThreadById(store, tid)?.draftPrompt ?? ''
      if (draft === composer.expandedValue()) return
      composer.value = draft
      scheduleContextEstimate(0)
    }),
    store.on('thread_status_changed', (tid) => {
      if (tid === getActiveThreadId()) {
        updateFooter()
        // A finished run changes the persisted history; refresh the estimate.
        scheduleContextEstimate(0)
      }
    }),
    store.on('message_queued', (tid) => {
      if (tid === getActiveThreadId()) updateQueueIndicator()
    }),
    store.on('thread_model_resolved', (tid) => {
      if (tid === getActiveThreadId()) modelPicker.sync()
    }),
    store.on('message_added', (tid) => {
      if (tid === getActiveThreadId()) updateFooter()
    }),
    // A switch loads the new thread's composer and re-reads its container run.
    // Only on the owner: the run's own progress writes its card into this
    // thread, and re-reading the run on that write would race the live update.
    store.select(
      (s) => [s.activeProjectId, s.activeThreadId] as const,
      () => {
        syncComposerThread()
        containerRun.refresh()
      },
      sameItems,
    ),
    // The active thread's own updates (model, mode, worktree, queue, status)
    // and a switch repaint the footer. Other threads' updates and this thread's
    // draft autosave do not.
    store.select(
      activeProjectThreadOf,
      () => {
        executionMode.refresh()
        footerOverflow.update()
        guardedYolo.refresh()
        hideBranchMismatch()
        hideDirtyWarning()
        updateState()
        updateFooter()
        updateQueueIndicator()
      },
      sameProjectThreadBesidesDraft,
    ),
    store.on('usage_updated', (tid) => {
      if (tid === getActiveThreadId()) updateFooter()
    }),
    store.on('context_updated', (tid) => {
      if (tid === getActiveThreadId()) updateFooter()
    }),
    store.select(activeProjectThreadOf, updatePlacementChip),
    onThreadPlacementsChange(updatePlacementChip),
    store.on('settings_changed', () => {
      void refreshThreadPlacements(api)
      void refreshAutomaticCheckoutPreview()
      void refreshContainerRunsSetting()
      void refreshPlanModeSetting()
      modelPicker.refresh()
      syncProfileLabel()
      void refreshImageCompatibilityWarning()
      // An added/edited provider (e.g. a freshly fetched HF list) changes pricing.
      refreshModelPricing()
      updateFooter()
      // Model / subagent changes alter the context window and tool set.
      scheduleContextEstimate(0)
    }),
    selectActiveWorkspace(store, () => {
      void refreshAutomaticCheckoutPreview()
    }),
    store.on('git_branch_changed', () => {
      void refreshAutomaticCheckoutPreview()
    }),
    store.on('thread_checkout_changed', (threadId) => {
      checkoutErrors.delete(threadId)
      updateCheckoutControl()
    }),
  ]

  const observer = new MutationObserver(() => {
    updateComposerPlaceholder()
  })
  observer.observe(followUps.root, { attributes: true, attributeFilter: ['hidden'] })

  // The advisory strips lead the card, so the first one showing is the first
  // thing on screen. They are the only children that need the rounded top edge:
  // everything below them paints on the frosted shell rather than a fill of its
  // own, and the draft box already rounds itself.
  const advisoryStrips = [
    guardedYolo.element,
    branchWarning,
    dirtyWarning,
    checkoutError,
    imageCompatibilityWarning,
    contextFitWarning,
  ]
  /**
   * Tag the topmost visible strip for CSS. `:first-child` cannot express this —
   * a strip is shown by clearing `hidden`, so the DOM-first one is usually
   * `display: none` and the radius would land on nothing, leaving the visible
   * banner's square corners poking through the card's hairline ring.
   */
  function markTopEdge(): void {
    const top = advisoryStrips.find((strip) => !strip.hidden)
    for (const strip of advisoryStrips) {
      strip.classList.toggle('is-composer-top', strip === top)
    }
  }
  // Five separate features raise and lower these strips, so watch the attribute
  // rather than trying to call markTopEdge from every one of them.
  const topEdgeObserver = new MutationObserver(markTopEdge)
  for (const strip of advisoryStrips) {
    topEdgeObserver.observe(strip, { attributes: true, attributeFilter: ['hidden'] })
  }
  markTopEdge()

  updateFooter()
  void refreshAutomaticCheckoutPreview()
  refreshModelPricing()
  syncComposerThread()
  scheduleContextEstimate(0)
  window.addEventListener('beforeunload', stopContextEstimates)
  return {
    handleStopShortcut,
    openModelPicker: (): void => {
      // Called from outside any click handler on the picker's own subtree
      // (e.g. a confirm dialog's resolved promise). Opening synchronously would
      // let that same click event's bubble phase reach the picker's own
      // outside-click closer after the menu opens, closing it right back.
      setTimeout(() => {
        modelPicker.openMenu()
      }, 0)
    },
    unmount(): void {
      branchWarningVersion++
      checkoutWarningVersion = null
      window.removeEventListener('beforeunload', stopContextEstimates)
      stopContextEstimates()
      draftAutosave.cancel()
      stopWatchingSessionDrafts()
      if (activeComposerThreadId) {
        setThreadDraftPrompt(store, activeComposerThreadId, composer.expandedValue())
      }
      unsubs.forEach((u) => {
        u()
      })
      unsubWorkspace()
      window.removeEventListener('copse:skills-changed', onSkillsChanged)
      document.removeEventListener('paste', onPaste)
      document.removeEventListener('keydown', disarmStopOnOtherKey, true)
      clearStopPending()
      document.removeEventListener('click', closeCheckoutMenu)
      observer.disconnect()
      topEdgeObserver.disconnect()
      followUps.destroy()
      nextStepHint.destroy()
      clientActionOffers.destroy()
      stopClientActions.forEach((stop) => {
        stop()
      })
      unbindDrop()
      unregisterAttachments()
      unsubscribeRecordings()
      if (recordingClockTimer !== null) window.clearInterval(recordingClockTimer)
      imageDescriptionSeq++
      descriptionPicker?.destroy()
      modelPicker.destroy()
      footerOverflow.destroy()
      guardedYolo.destroy()
      executionMode.destroy()
      containerRun.destroy()
      planControl.destroy()
      footerCompact.destroy()
      portraitPanelControls.destroy()
      branchControl.destroy()
      indexStatusChip.destroy()
      skillPicker.destroy()
    },
  }
}
