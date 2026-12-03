---
name: create-copse-pr
description: Open an authorized Copse pull request after focused validation without waiting for a local model.
---

# Create a Copse pull request

Follow the repository's draft, CI and screenshot rules. State what you actually
tested in the PR's Validation section. When the target is main, the installed
[Mac Studio service](../../../packages/review/STUDIO.md) polls for ready PRs
and reviews the current commit after the PR is opened. Do not wait for it or
push a branch merely to make Gemma available. It is advisory, does not verify
screenshots, and does not replace Luna or the existing merge checks.
