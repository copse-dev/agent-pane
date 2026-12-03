---
name: create-copse-pr
description: Open an authorized Copse pull request. Before opening a user-visible UI or workflow change, attempt the read-only Gemma UX preflight on the Mac Studio and record what it actually reviewed.
---

# Create a Copse pull request

Use this after implementation and focused validation, before creating the PR. It
does not authorize publication. Follow the repository's normal review, draft,
CI and screenshot rules.

1. Pin the exact target branch tip and candidate commit as full SHAs. Use the
   actual PR base (including a stacked base), not always main. Include the
   applicable changes to routine Send, modals, consent, navigation, settings,
   setup and other routine user journeys, even if the relevant code lives
   outside the renderer. Skip Gemma for changes that cannot affect such a flow.
2. For applicable changes, attempt the preflight before opening the PR when both
   commits are already available on the Mac Studio and its trusted Copse
   reviewer checkout is set up. From the candidate checkout on the Studio, run
   the script from that separate, maintainer-approved reviewer checkout:

   ```sh
   umask 077
   report=$(mktemp)
   bash /path/to/trusted/copse/.agents/skills/create-copse-pr/scripts/gemma-preflight.sh \
     "$BASE_SHA" "$HEAD_SHA" > "$report"
   ```

   See the [Studio reviewer setup](../../../packages/review/README.md#optional-mac-studio-advisory-ux-reviewer).
   Do not execute the candidate branch's reviewer, push code merely to get it
   onto the Studio, or use a hosted fallback. If the Studio, trusted checkout,
   model or exact commits are unavailable, continue normally and record why.
   Use a checkout with all review objects present locally. The launcher does not
   fetch missing Git objects or download Git LFS content.

3. Read the report. Address concrete, independently verified UX issues before
   publishing when in scope. Record the outcome in the PR's Validation section:
   completed with findings or without findings, incomplete, unavailable, or not
   applicable. A completed empty report is not a UX pass. Summarize verified
   findings rather than posting the raw local report. If revisions move, rerun
   before publication when feasible or record that the review is stale. The
   report is advisory: no merge approval, required status, screenshot
   attestation, or change to Luna. Use the existing screenshot skills to
   capture and inspect pixels separately.
