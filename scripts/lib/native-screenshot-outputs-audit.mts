/** Audited finite native outputs that cannot be inferred from a literal capture call.
 * A changed producer revokes its declarations until the output paths are audited again.
 * No wildcard, arbitrary PNG literal or browser-demo reference grants ownership.
 */
export const AUDITED_NATIVE_OUTPUTS: Readonly<
  Record<string, { readonly sourceSha256: string; readonly filenames: readonly string[] }>
> = {
  'tests/e2e/acp-auth-error.e2e.ts': {
    sourceSha256: '32631700988dbc2a43f006533b63ad79c533f0f9b7c161d177ad3f2ab752f461',
    filenames: [
      'acp-auth-error.png',
      'acp-auth-expired-mid-turn.png',
      'claude-org-check-auth-error.png',
      'codex-workspace-routing-auth-error.png',
      'cursor-acp-auth-error.png',
    ],
  },
  'tests/e2e/browser-network-policy.e2e.ts': {
    sourceSha256: 'a40ad6a906edce36bdd95649d98c2725fe1008a6de8eedac1444eb47c0485fb3',
    filenames: ['browser-preview-network-policy.png', 'browser-user-new-tab.png'],
  },
  'tests/e2e/browser-permissions.e2e.ts': {
    sourceSha256: '6c3b8c2f9fa242a575d343713fe803751989b6c72fa9529037a840428be4d704',
    filenames: ['browser-permissions-denied.png'],
  },
  'tests/e2e/composer-surface.e2e.ts': {
    sourceSha256: '827420e25d14f6981810507442bf21dd993d2e9cb18574b0ff214f7852df5163',
    filenames: [
      'composer-surface-card-dark.png',
      'composer-surface-card-light.png',
      'composer-surface-dark.png',
      'composer-surface-light.png',
    ],
  },
  'tests/e2e/context-wheel-classifier.e2e.ts': {
    sourceSha256: 'd9ec08a769f890ffd456391eef8d0d07120b9aa0c989063ab6ed07b8608b20c7',
    filenames: ['context-wheel-classifier-configured.png', 'context-wheel-classifier-none.png'],
  },
  'tests/e2e/context-wheel.e2e.ts': {
    sourceSha256: '41434ea106e6e93860bda0d149220d034dc809ab6c67b361d9a1918c85ef3139',
    filenames: ['context-wheel-live-running.png', 'context-wheel-seeded-30pct.png'],
  },
  'tests/e2e/file-viewer-changes.e2e.ts': {
    sourceSha256: '72bb1930430f0fc3cfcfc91334d2e5cfabdc815077ba0c2f7f7ec249c3e79d9c',
    filenames: ['file-viewer-copse-strong-dark.png', 'file-viewer-copse-strong-light.png'],
  },
  'tests/e2e/footer-branch-picker.e2e.ts': {
    sourceSha256: '09ba9923d244eeda7ba2f434c1bc6dd5ff53e7ff801d53ad10fb862daf011993',
    filenames: ['footer-branch-picker-compact-220.png', 'footer-branch-picker-compact-320.png'],
  },
  'tests/e2e/foreground-shell-yield.e2e.ts': {
    sourceSha256: '42283108f52b0bb8cead41207b06630e20cbe16b8d333b2b718b5028a4951a8f',
    filenames: [
      'foreground-shell-yield-cancelled.png',
      'foreground-shell-yield-completed.png',
      'foreground-shell-yield-deadline.png',
      'foreground-shell-yield-failed.png',
      'foreground-shell-yield-running.png',
    ],
  },
  'tests/e2e/git-changes-thread-retention.e2e.ts': {
    sourceSha256: '07a051b7cbe250d79e34650ac7d89306775918fc92d5820180ac2cb035c6f01c',
    filenames: ['git-changes-thread-retention.png'],
  },
  'tests/e2e/light-contrast-controls.e2e.ts': {
    sourceSha256: '08cafe06a857e461d698ce2d3a5ae07f4d0b8fa25a8345a7ad397121fd686993',
    filenames: [
      'light-contrast-changes-badge-dark.png',
      'light-contrast-changes-badge-light.png',
      'light-contrast-save-button-dark.png',
      'light-contrast-save-button-light.png',
    ],
  },
  'tests/e2e/malformed-tool-call-inspector.e2e.ts': {
    sourceSha256: 'b08933dd45acf239503deb2230a55e71df1c87b3b5c96b226ee0849d22cd927a',
    filenames: ['malformed-tool-call-inspector.png', 'truncated-tool-call-inspector.png'],
  },
  'tests/e2e/markdown-ordered-list-spacing.e2e.ts': {
    sourceSha256: 'c4b1bef64a3ed494111ae6b06f0d61cff4f9bf7f8986eaaae0f655399eb9145f',
    filenames: ['markdown-ordered-list-after.png', 'markdown-ordered-list-before.png'],
  },
  'tests/e2e/mcp-validate.e2e.ts': {
    sourceSha256: 'f0deee78991b3bfed15ce01ccd634c75f4dbd1ac936fc97cd1d3883fa12feac0',
    filenames: ['mcp-native-profile-error.png', 'mcp-native-simulator-creation-error.png'],
  },
  'tests/e2e/mermaid-diagram.e2e.ts': {
    sourceSha256: '5680eab13095d8fe27ce8fecf04489c450de546419826a7e3e30b38a80beeeb3',
    filenames: ['mermaid-preview-attacker-guest.png'],
  },
  'tests/e2e/mermaid-parity.e2e.ts': {
    sourceSha256: '659277b0160d3cf4ec08df4c1c9c9a2eda41f44480456d0fb83d92b56401a81d',
    filenames: [
      'mermaid-parity-class.png',
      'mermaid-parity-flowchart.png',
      'mermaid-parity-math.png',
      'mermaid-parity-sequence.png',
      'mermaid-parity-wide.png',
    ],
  },
  'tests/e2e/native-isolated-workers.e2e.ts': {
    sourceSha256: '296ef92ed8e8e0daa7ea5cf2ce0204e17895ad464b5dcf9f688a30d31b9c9c3a',
    filenames: [
      'native-isolated-worker-preparation.png',
      'native-isolated-workers-cancelled-clean.png',
      'native-isolated-workers-cancelled-dirty.png',
      'native-isolated-workers-running.png',
      'native-isolated-workers.png',
    ],
  },
  'tests/e2e/new-thread-default-branch.e2e.ts': {
    sourceSha256: '262e65948bffa964ef2736fde280405d5e730c0607620b06cff8e2c7d8011126',
    filenames: [
      'new-thread-default-branch-explicit-sent.png',
      'new-thread-default-branch-shared-picker.png',
      'new-thread-default-branch-shared-sent.png',
      'new-thread-default-branch-startup-sent.png',
      'new-thread-default-branch-worktree-picker.png',
      'new-thread-default-branch-worktree-sent.png',
    ],
  },
  'tests/e2e/paired-browser-chat.e2e.ts': {
    sourceSha256: '9624f7de979588b96c1095de19170948f723c6d435dc5a23a9755550eb5e9d85',
    filenames: [
      'paired-browser-approval-dark.png',
      'paired-browser-approval-light.png',
      'paired-browser-approval-retry-short-dark.png',
      'paired-browser-approval-retry-short-light.png',
      'paired-browser-companion-live.png',
      'paired-browser-companion-saved-view.png',
      'paired-browser-plan-comments.png',
      'paired-browser-plan-review.png',
    ],
  },
  'tests/e2e/pane-loading.e2e.ts': {
    sourceSha256: '2189e7a8f25e6e8216028032d10db5e0da277b10ae9421b951b65296ea79ac5d',
    filenames: [
      'pane-loading-changes.png',
      'pane-loading-memories.png',
      'pane-loading-pull-requests.png',
      'pane-loading-review-picker.png',
      'pane-loading-roadmap.png',
    ],
  },
  'tests/e2e/pane-popout.e2e.ts': {
    sourceSha256: '13623cc1a63b30f090ba91eb25cb2b04a4d3dbaf2af9b285fe1d4493741def1e',
    filenames: [
      'pane-popout-browser.png',
      'pane-popout-changes.png',
      'pane-popout-explorer.png',
      'pane-popout-prs.png',
      'pane-popout-roadmap.png',
    ],
  },
  'tests/e2e/pr-provenance.e2e.ts': {
    sourceSha256: 'ef6ecd28d715d5bc5be6fe2a3ff3d98189178422983e6878f16a49510a140a9a',
    filenames: ['pr-native-provenance-offline-restart.png', 'pr-native-provenance.png'],
  },
  'tests/e2e/queued-held.e2e.ts': {
    sourceSha256: '1c465319b5be3acb86c84bc31b45eb7201871cdffa87ae28f3f0712ee9f0e3ac',
    filenames: [
      'queued-held-contrast-dark.png',
      'queued-held-contrast-light.png',
      'queued-reviewed-canonical-row.png',
    ],
  },
  'tests/e2e/queued-message-delete.e2e.ts': {
    sourceSha256: 'f30a414089427ffb02b9592a4a6d14eebaf08ba01cd971b3f34228ddf595d144',
    filenames: ['queued-actions-row-hover-dark.png', 'queued-actions-row-hover-light.png'],
  },
  'tests/e2e/scroll-to-bottom.e2e.ts': {
    sourceSha256: '4e43aafa2dad5d4cd36d2d6ac797622a0c1e3d7cd9d09b806b92372a9d03f179',
    filenames: ['scroll-to-bottom-dark.png', 'scroll-to-bottom-light.png'],
  },
  'tests/e2e/settings-acp-agents-list.e2e.ts': {
    sourceSha256: '9b41be6b747f2b188cc411d87c42f8bdccd8c214ab97ca269fef9f7faab1db21',
    filenames: [
      'settings-acp-agents-list-codex-check-failed.png',
      'settings-acp-agents-list-codex-ready.png',
      'settings-acp-agents-list-page-2.png',
      'settings-acp-agents-list.png',
    ],
  },
  'tests/e2e/settings-automations.e2e.ts': {
    sourceSha256: 'aa74e911f9a91b35f06f0150d23bc6bcec59b78e62d178d048f753a3097c7238',
    filenames: ['settings-automation-form-page-2.png', 'settings-automation-form.png'],
  },
  'tests/e2e/settings-classifiers-install.e2e.ts': {
    sourceSha256: 'b6c290b2aba9a12d367d1a06e67630e35e90dcd32d2eb2bee367b9ac395c9cf2',
    filenames: [
      'settings-classifiers-install-bad-revision.png',
      'settings-classifiers-install-no-space.png',
      'settings-classifiers-install-offline.png',
    ],
  },
  'tests/e2e/settings-classifiers.e2e.ts': {
    sourceSha256: '349252db8750d7424bc0dca34f864e0629ebac70c4771814482aac613045183a',
    filenames: [
      'settings-classifiers-perplexity-decider-direct.png',
      'settings-classifiers-perplexity-decider-flash.png',
      'settings-classifiers-perplexity-decider.png',
    ],
  },
  'tests/e2e/settings-model-parameters.e2e.ts': {
    sourceSha256: 'b05fbb9d1ad58fa8be306b84a44868f95ffbb856298455d048f1fb4a02288424',
    filenames: [
      'settings-model-parameters-glm-4-7-flash-page-2.png',
      'settings-model-parameters-glm-4-7-flash-page-3.png',
      'settings-model-parameters-glm-4-7-flash.png',
      'settings-model-parameters-glm-5-3-flash-page-2.png',
      'settings-model-parameters-glm-5-3-flash-page-3.png',
      'settings-model-parameters-glm-5-3-flash.png',
      'settings-model-parameters-page-2.png',
      'settings-model-parameters-page-3.png',
      'settings-model-parameters-rule-chat-model.png',
      'settings-model-parameters-verbosity.png',
      'settings-model-parameters.png',
    ],
  },
  'tests/e2e/settings-provider-hosts.e2e.ts': {
    sourceSha256: '71e7eb052280f9c1f2596e8a96c0729efaa0e5b5611334061f33c012785584e2',
    filenames: [
      'settings-provider-hosts-page-2.png',
      'settings-provider-hosts.png',
      'settings-provider-hosts-long-list.png',
      'settings-provider-hosts-long-list-page-2.png',
    ],
  },
  'tests/e2e/settings-sources-cursor-hooks.e2e.ts': {
    sourceSha256: 'dacbd35c017f031fd4aee1207bf92ee413b35033d164e5f8b04fd1166b7c20e5',
    filenames: ['settings-sources-hooks-page-2.png', 'settings-sources-hooks.png'],
  },
  'tests/e2e/settings-sources-hook-test.e2e.ts': {
    sourceSha256: 'b0ae06380ae54e8cc23a7aab06a8c7e96405a0384c3325ada4b674c70cd35b5c',
    filenames: ['settings-sources-hook-test-page-2.png', 'settings-sources-hook-test.png'],
  },
  'tests/e2e/settings-terminal-history-toggle.e2e.ts': {
    sourceSha256: '91a7fdff1cbea3d01ae0369fee4387f717101c40896467e74e3cf77bc82acb2a',
    filenames: [
      'settings-terminal-history-toggle-off-page-2.png',
      'settings-terminal-history-toggle-off.png',
      'settings-terminal-history-toggle-page-2.png',
      'settings-terminal-history-toggle.png',
    ],
  },
  'tests/e2e/sidebar-other-projects-activity.e2e.ts': {
    sourceSha256: '481e58146ac80af45ced59f978cbe10466cf491154f91f281c34c9a729755599',
    filenames: ['sidebar-unopened-activity-1600.png', 'sidebar-unopened-activity-800.png'],
  },
  'tests/e2e/terminal-display.e2e.ts': {
    sourceSha256: '02f331ea4b8043dcb4decee56a40f78a1eed1d38bea6460dc2edb060c5775500',
    filenames: ['terminal-copse-strong-dark.png', 'terminal-copse-strong-light.png'],
  },
  'tests/e2e/thread-explainer-drawing.e2e.ts': {
    sourceSha256: '7d150b044981049f6060b9a2ef38b0abd5bd9e4c8119fd116f99a75f05f05f44',
    filenames: [
      'explainer-drawing-1-player.png',
      'explainer-drawing-1.png',
      'explainer-drawing-2-player.png',
      'explainer-drawing-2.png',
      'explainer-drawing-narrow-player.png',
      'explainer-drawing-narrow.png',
      'explainer-text-alignment-player.png',
      'explainer-text-alignment.png',
    ],
  },
  'tests/e2e/thread-explainer-scenes.e2e.ts': {
    sourceSha256: '6cde6a5862f9f5b9baa556966fef5113ffd55b16d07eb4ab89a6cd4a75053b2d',
    filenames: [
      'explainer-scenes-1-player.png',
      'explainer-scenes-1.png',
      'explainer-scenes-2-player.png',
      'explainer-scenes-2.png',
    ],
  },
  'tests/e2e/thread-explainer.e2e.ts': {
    sourceSha256: 'f682b677eb11d19326b3046ea7a3edfb1dff28442fe8274ea8e17dddd2994dc8',
    filenames: ['thread-explainer-player.png'],
  },
}
