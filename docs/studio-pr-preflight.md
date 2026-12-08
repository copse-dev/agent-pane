# Studio PR preflight (advisory)

Run this helper from a **trusted Copse tools checkout** with its Node 24+ dependencies installed. The candidate itself need not be checked out:

```sh
node scripts/studio-preflight.mts --repo /path/to/local/copse \
  --base <full-refreshed-base-commit> --head <full-candidate-commit>
```

Refresh both commit IDs immediately before any comparison. A stacked PR uses its exact target commit as base. When a candidate does not yet descend from that base, the helper reports unavailable; rebase or use the already reviewed merge candidate, not an older merge base. This check is intentionally for exact committed content, not for unstaged changes. The local candidate object store should already contain both commits; this helper does not fetch or check out any refs.

## Before opening a PR

[`AGENTS.md`](../AGENTS.md#before-opening-a-pr) calls for this advisory before opening a Copse PR. Set `TRUSTED_COPSE_TOOLS` to the absolute path of an independently trusted tools checkout, `CANDIDATE_REPO` to the absolute path of the local repository containing the committed objects, and `BASE_SHA` / `HEAD_SHA` to the refreshed full target and candidate commit IDs. Use the trusted tools checkout's Node 24+ environment and installed dependencies. For this advisory, do not run a candidate version of the helper or execute candidate files, hooks, dependencies or audit code on the Studio.

If the trusted helper, environment or exact commits are unavailable, report that limitation and continue the existing validation workflow. Do not install candidate dependencies or substitute an old merge base to obtain an advisory result. This conditional also continues under `set -e -u`:

```sh
if [ -z "${TRUSTED_COPSE_TOOLS:-}" ] || [ -z "${CANDIDATE_REPO:-}" ] || \
  [ -z "${BASE_SHA:-}" ] || [ -z "${HEAD_SHA:-}" ]; then
  printf '%s\n' 'Advisory warning: duration inventory unavailable; resolve trusted tools and exact committed refs, then continue existing pre-PR checks.' >&2
elif node "$TRUSTED_COPSE_TOOLS/scripts/studio-preflight.mts" \
  --repo "$CANDIDATE_REPO" --base "$BASE_SHA" --head "$HEAD_SHA"; then
  printf '%s\n' 'Duration inventory completed (advisory only; no test-pass or merge claim).'
else
  studio_duration_status=$?
  printf 'Advisory warning: duration inventory exited %s; inspect its output and continue existing pre-PR checks.\n' "$studio_duration_status" >&2
fi
```

In the PR's existing Validation notes, record the exact identities and each `newMissing` filename from valid output with matching base/head, `advisory: true` and `sender: "not-run"`. Missing or invalid output is **unavailable**, even if a process returned zero; never call it clean or a candidate defect. A valid empty `newMissing` list means no newly unweighted specs, not that tests passed or all historical timing gaps are filled. Continue the existing applicable local, hosted and native checks for every outcome. No status, approval or merge decision is produced by this advisory.

## Interpreting the checks

- The duration check uses the same CI-spec inventory as the existing test oracle. It names newly added, renamed or newly enabled CI specs lacking a recorded timing and reports the two total missing counts for context. Measure the actual spec with the regular trusted test path, then record its measured weight; don't guess timings. Including a measured duration does not itself prove the test passed.
- For local pre-PR use, invoke only the duration inventory. Report `newMissing` filenames as an advisory warning and continue the existing checks for findings or unavailable evidence; neither exit 1 nor exit 2 is a new gate. A clean inventory is not a passing test or merge recommendation.
- Optional `--sender-audit` wiring is deferred. The diagnostic flag runs the existing trusted sender audit over regular committed TypeScript source copied into a disposable private workspace as **data**, and does not execute candidate code, dependencies, hooks, or any candidate version of the audit. Its raw `failed` result does not distinguish an audit-version mismatch with the base, a candidate audit-policy change, or a new defensive-check finding. Do not present it as a candidate defect without a compatible unchanged-base control and independent review of policy changes; validate revised policy through the appropriate hosted CI.
- Exit 0 means no findings among checks invoked; 1 means a new unweighted spec or sender audit failure; 2 means unavailable or invalid inputs. The result is advisory and never replaces required GitHub CI, visual review or native smoke. Request native smoke separately when UI ambiguity warrants it; use trusted code, an isolated app profile and the real native entry point.

Focused controls use the standard repository runner: `pnpm test -- studio-preflight`.
The `scripts/studio-preflight.test.ts` filename also makes them discoverable by the full `pnpm test` / `pnpm run check` suite.
