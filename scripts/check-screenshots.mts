/**
 * Reference-screenshot freshness — planner + hard gate.
 *
 * A UI change that the oracle (scripts/test-oracle.mts) maps to a
 * screenshot-producing e2e spec keeps its committed reference PNG(s) in sync
 * one of two ways: the diff refreshes them itself, or the CI `e2e` job re-renders
 * them into an immutable candidate artifact. Reference shots are pixel-rendered
 * on the CI runner, so the sanctioned path is to download, review, and explicitly
 * accept the artifact's intended hashes.
 *
 * Two modes (both pure static analysis over the diff — no build, no Electron, no
 * extra rerun of the e2e tier):
 *
 *   --plan   Advisory planner. Emits `needs-regen=<true|false>` to GITHUB_OUTPUT
 *            (and prints which shots will be refreshed) but NEVER fails. ci.yml
 *            runs it to annotate the run. Stale shots don't block the PR — the
 *            e2e gate run preserves them as candidate artifacts for review.
 *
 *   (default) Hard gate for local/manual use: exits non-zero when shots look
 *            stale and the `update-screenshots` label is absent.
 *
 * needs-regen is true when the change affects reference shots AND either the
 * `update-screenshots` label is set (force-refresh) or some affected shot wasn't
 * already refreshed in the diff (stale). A diff that hand-refreshes every
 * affected PNG needs no regen.
 *
 * A third, non-gating mode serves the reconcile steps:
 *
 *   --own-paths  Print the reference PNGs this branch OWNS (see
 *                lib/screenshot-scope.mts) — the shots it may keep with `--ours`
 *                when a merge with main conflicts on them. A lone `*` means scope
 *                is unavailable and the caller should keep everything.
 *
 * Run: UPDATE_SCREENSHOTS_LABEL=<true|false> node scripts/check-screenshots.mts [--plan] --base <ref>
 */
import { appendFileSync } from 'node:fs'
import { changedFiles, computeScreenshotGate } from './test-oracle.mts'
import { ownedScreenshotPaths } from './lib/screenshot-scope.mts'
import { nonEmptyStringOr } from '../src/shared/unknown-value.mts'

function parseBase(argv: string[]): string {
  const i = argv.indexOf('--base')
  const next = i >= 0 ? argv[i + 1] : undefined
  return nonEmptyStringOr(next, 'origin/main')
}

/** Set a GitHub Actions step output when running in CI; a no-op locally. */
function emitOutput(name: string, value: string): void {
  const file = process.env['GITHUB_OUTPUT']
  if (file) appendFileSync(file, `${name}=${value}\n`)
}

function main(): void {
  const argv = process.argv.slice(2)
  const base = parseBase(argv)
  const labeled = process.env['UPDATE_SCREENSHOTS_LABEL'] === 'true'

  // Ownership list for the reconcile steps' per-file merge resolution: the shots
  // this branch may keep with `--ours` when main re-rendered the same PNG. Every
  // other conflicting shot takes main's version, so an unrelated re-render on a
  // stale branch stops reverting main (see lib/screenshot-scope.mts). A lone `*`
  // means scope is unavailable — the caller keeps the blanket `--ours` policy.
  if (argv.includes('--own-paths')) {
    const owned = ownedScreenshotPaths(base)
    console.log(owned === null ? '*' : owned.join('\n'))
    return
  }

  const baseSelectorHosts = new Map<string, string>()
  const changed = changedFiles(base, baseSelectorHosts)
  if (changed === null) {
    // No merge-base: which shots the change affects is unknown. Say so rather
    // than report "none affected" from an empty diff; the hard gate fails closed.
    const why = `screenshot plan: no merge-base with ${base} — cannot tell which reference shots are affected`
    if (argv.includes('--plan')) {
      emitOutput('needs-regen', 'true')
      console.log(`::warning::${why}`)
      return
    }
    console.error(`✗ ${why}. Fetch the base unshallowed or pass --base <ref>.`)
    process.exit(1)
  }
  const gate = computeScreenshotGate(changed, labeled, baseSelectorHosts)

  // Regenerate when the change touches reference shots and they aren't already
  // all refreshed in the diff — or whenever the label forces a refresh.
  const needsRegen = gate.affected.length > 0 && (gate.labeled || gate.missing.length > 0)

  if (argv.includes('--plan')) {
    emitOutput('needs-regen', needsRegen ? 'true' : 'false')
    if (!gate.affected.length) {
      console.log('✓ screenshot plan: no reference screenshots affected — no regen needed')
    } else if (needsRegen) {
      const shots = gate.missing.length ? gate.missing : gate.affected
      console.log(
        `screenshot plan: ${String(shots.length)} reference shot(s) will be regenerated and ` +
          'attached as an immutable CI artifact ' +
          (gate.labeled ? '(update-screenshots label present):' : '(stale shots detected):'),
      )
      for (const p of shots) console.log(`      tests/e2e/screenshots/${p}`)
    } else {
      console.log(
        `✓ screenshot plan: ${String(gate.affected.length)} shot(s) affected, all refreshed in this diff — no regen needed`,
      )
    }
    return
  }

  // Hard gate (local/manual): fail on stale-and-unlabeled.
  if (gate.ok) {
    if (!gate.affected.length) console.log('✓ screenshot gate: no reference screenshots affected')
    else if (gate.labeled)
      console.log(
        `✓ screenshot gate: ${String(gate.affected.length)} shot(s) affected; ` +
          'update-screenshots label present (CI will regenerate them)',
      )
    else
      console.log(
        `✓ screenshot gate: ${String(gate.affected.length)} shot(s) affected, all refreshed in this diff`,
      )
    return
  }

  console.error(
    `\n✗ screenshot gate: ${String(gate.missing.length)} reference screenshot(s) look stale.\n\n` +
      '  This change is mapped (by the test oracle) to screenshot-producing e2e or\n' +
      '  demo spec(s), but these committed reference hashes were not refreshed in the diff:\n',
  )
  for (const p of gate.missing) console.error(`      tests/e2e/screenshots/${p}`)
  console.error(
    '\n  On CI the e2e and demo tiers re-render these shots into an immutable candidate\n' +
      '  artifact; same-repository PRs also get a view-only compare link. Review\n' +
      '  them, then accept the intended hashes (the PR comment gives an acceptance\n' +
      '  command). Add the `update-screenshots` label when you need the complete\n' +
      '  reference set rendered.\n',
  )
  process.exit(1)
}

main()
