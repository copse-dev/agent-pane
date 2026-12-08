/**
 * Strings only the test scenario runner and the test bridge carry. A build
 * that compiles `__COPSE_TEST_SCENARIOS__` out must not contain any of them:
 * `scripts/build.mts` checks a release build's bundles, and
 * `scripts/build-tauri.mts` a shell build that is not an e2e build.
 */
export const TEST_SCENARIO_MARKERS = [
  'test:setMockScenario',
  'test:releaseMockScenario',
  'Mock scenario',
  'No host-authorized coordination demo run',
  'Run the scripted coordination demo as the license collector.',
  'Scripted coordination demo — completed',
  // native-human-confirmation.ts: COPSE_E2E=1 approving every native confirmation.
  'native confirmation approved by the test scenario runner',
] as const

/** The markers `bundle` still carries. */
export function leakedTestScenarios(bundle: string): string[] {
  return TEST_SCENARIO_MARKERS.filter((marker) => bundle.includes(marker))
}
