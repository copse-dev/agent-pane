# Changelog and release notes

The canonical changelog is the set of
[GitHub Releases](https://github.com/copse-dev/copse-releases/releases). Published
release notes are owned and maintained with the GitHub Release; this file holds
only the notes in flight — `Unreleased`, and the section for the version being
released — rather than copying every published entry.

## Unreleased

- Ordinary desktop messages send straight from the composer again. Review
  before sending remains optional for ordinary messages, and Copse asks once
  when you trust a new project.
- When a shell approval opens in the focused chat, Copse shows the approval
  directly without a separate “Review permission” step. Pending requests are
  still available in Activity.
- An explicitly machine-local terminal asks once before opening if the project
  sandbox is unavailable. On macOS, ordinary confined project terminals don't
  ask again.
- Settings remembers successful checks for unchanged connections when you reopen
  it. Normal Claude and Codex turns refresh the available model list; built-in
  connections can also refresh a stale list when you open a workspace. Copse
  stops before sending if it can't confirm a requested switch to an advertised
  model on a reused session.
- Send and Done stay within the annotation toolbar in narrow Browser and Desktop
  panes without shrinking their click targets.

## 0.1.0-beta.19

- Screen readers now announce the Settings dialog by name when it opens.
- The annotation tools stay on one row in a narrow Browser or Desktop pane, where
  they used to wrap over the page being marked up. Ink colour is now one button
  on the strip, and in a tight pane the four shapes share a single button.
- One oversized request from a window no longer crashes that window and reloads
  it. The request fails on its own, and Copse's log names it.
- When Electron hits a fatal error in Copse's main process, such as running out
  of memory, Copse now quits and a crash report is written. Before this, the app
  froze at full CPU until it was force-quit.

- Copse no longer decodes Brotli-compressed HTTP responses itself, closing
  CVE-2026-111497, a remote code execution flaw in the Brotli decoder of the
  Node.js that Electron bundles. Copse now asks servers for gzip instead, and a
  server that sends Brotli anyway fails that request. The guard lifts itself
  once Copse ships an Electron with a fixed Node. Thread containers now start
  from Node 24.22.1, which has the fix.
- Package installs no longer need a third-party tool installed first, so there
  is nothing extra to approve before an install, and updating a coding-agent
  adapter that is already installed no longer asks. A package that public
  malware lists flag is refused when it is downloaded.
- Package installs an agent runs no longer pick up versions published to npm,
  PyPI or crates.io in the last 48 hours; they install the newest older version
  instead, and say which packages had newer versions left out. Installs from a
  lockfile, and installs you run yourself in a terminal, are unaffected.

## Release-note process

1. Add a user-facing entry under `Unreleased` in the PR that makes the change.
2. The version bump ([`scripts/release-bump.mts`](scripts/release-bump.mts), run
   weekly by `release-bump.yml`) renames `Unreleased` to `## <version>`, opens a
   new empty `Unreleased`, and drops the previous version's section, which its
   published GitHub Release already records. Do not rename these headings by
   hand.
3. The GitHub Release body is generated from the `## <version>` section with the
   supported OS, architectures, and update channel added
   ([`scripts/release-notes.mts`](scripts/release-notes.mts)). Before announcing
   the release, add known issues, data migrations, and recovery implications to
   it. Copse supports forward fixes only; do not recommend a downgrade. The
   in-app update prompt shows each skipped version's notes from below the
   body's `<!-- copse:changelog -->` marker, so keep that line when editing.
4. Link issues or pull requests that provide important detail without exposing
   confidential security-report information.

The complete shipping procedure is in
[docs/release-checklist.md](docs/release-checklist.md).
