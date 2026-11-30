import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'

/**
 * The environment variable CI sets where the real-toolchain fixtures must run.
 * The `check` job on hosted Linux installs every tool these fixtures need, so
 * there a missing tool is a provisioning regression, not a host difference.
 */
export const REQUIRE_TOOL_FIXTURES_ENV = 'COPSE_REQUIRE_TOOL_FIXTURES'

/**
 * Skip a real-toolchain fixture whose tool is not installed — except where CI
 * requires the fixtures, where it fails and names the missing tool instead.
 *
 * These fixtures (Cargo, Go, uv, pip, rustup) skip on any host without the
 * tool, so nothing showed whether CI ever ran them (#4387). A fixture that
 * silently skips on every CI run is no test at all.
 */
export function skipUnlessToolInstalled(t: TestContext, reason: string): void {
  if (process.env[REQUIRE_TOOL_FIXTURES_ENV] === '1') {
    assert.fail(
      `${reason}. ${REQUIRE_TOOL_FIXTURES_ENV}=1 is set, so a missing tool fails this fixture instead of skipping it: install the tool in the job that sets it.`,
    )
  }
  t.skip(reason)
}
