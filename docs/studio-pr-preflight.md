# Studio PR preflight (advisory)

Run this helper from a **trusted Copse tools checkout** with its Node 24+ dependencies installed. The candidate itself need not be checked out:

```sh
node scripts/studio-preflight.mts --repo /path/to/local/copse \
  --base <full-refreshed-base-commit> --head <full-candidate-commit>
```

Refresh both commit IDs immediately before any comparison. A stacked PR uses its exact target commit as base. When a candidate does not yet descend from that base, the helper reports unavailable; rebase or use the already reviewed merge candidate, not an older merge base. This check is intentionally for exact committed content, not for unstaged changes. The local candidate object store should already contain both commits; this helper does not fetch or check out any refs.

- The duration check uses the same CI-spec inventory as the existing test oracle. It names newly added, renamed or newly enabled CI specs lacking a recorded timing and reports the two total missing counts for context. Measure the actual spec with the regular trusted test path, then record its measured weight; don't guess timings. Including a measured duration does not itself prove the test passed.
- For local pre-PR use, invoke only the duration inventory. Report `newMissing` filenames as an advisory warning and continue the existing checks for findings or unavailable evidence; neither exit 1 nor exit 2 is a new gate. A clean inventory is not a passing test or merge recommendation.
- Optional `--sender-audit` wiring is deferred. The diagnostic flag runs the existing trusted sender audit over regular committed TypeScript source copied into a disposable private workspace as **data**, and does not execute candidate code, dependencies, hooks, or any candidate version of the audit. Its raw `failed` result does not distinguish an audit-version mismatch with the base, a candidate audit-policy change, or a new defensive-check finding. Do not present it as a candidate defect without a compatible unchanged-base control and independent review of policy changes; validate revised policy through the appropriate hosted CI.
- Exit 0 means no findings among checks invoked; 1 means a new unweighted spec or sender audit failure; 2 means unavailable or invalid inputs. The result is advisory and never replaces required GitHub CI, visual review or native smoke. Request native smoke separately when UI ambiguity warrants it; use trusted code, an isolated app profile and the real native entry point.

Focused controls use the standard repository runner: `pnpm test -- studio-preflight`.
The `scripts/studio-preflight.test.ts` filename also makes them discoverable by the full `pnpm test` / `pnpm run check` suite.
