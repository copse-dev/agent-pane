---
title: Quickstart
description: Open a project, pick a model, and send a first prompt you can verify.
---

# Quickstart

## Fastest path

1. [Install](install.md) Copse and launch it.
2. Open a project folder that you are comfortable sharing with your model.
3. If Copse asks whether you trust the project, review the folder first.
   You can leave it untrusted to keep project MCP servers and auto-run off.
4. [Connect a model](connect-a-model.md) and select it in the model picker.
5. Send “How do I run this project's tests? Show me which file defines the
   command.”

**Check the reply.** You should see your message in the thread, followed by a
reply or a card showing what the agent is reading. Compare the command with
the file it names.

If the composer stays empty or the model picker has no entries, go to
[Connect a model](connect-a-model.md). If a dialog interrupts a command you
expected to run, read [Approvals](approvals.md).

## What “in control” looks like

- File edits appear in the Changes pane. Safe worktree edits land directly with
  a backup; edits that cannot be applied safely wait for your approval.
- Commands that leave the [project sandbox](project-sandbox.md) ask first,
  unless they match a [recognised auto-approval shape](auto-approval.md).
- The integrated **Shells** tab is your terminal. It is not the agent’s
  `run_shell` tool and it is not sandboxed. That is intentional.

Running from source? To try the interface with a scripted reply, restart with
`COPSE_PANEL_MOCK_LLM=1 pnpm run dev`.
