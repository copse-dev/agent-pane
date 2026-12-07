# Releasing Copse for macOS

How to publish signed, notarized macOS builds through Copse's public stable and
beta channels. Run the [general release checklist](release-checklist.md) for
every release; this document covers channel policy and macOS packaging.

The supported target is macOS 26 or newer on Apple Silicon (`arm64`) and Intel
(`x64`). Copse cannot use the Mac App Store or TestFlight because its shell and
PTY functionality is incompatible with the App Sandbox. Distribution is a
Developer ID-signed, Apple-notarized direct download with updates from the
public, binary-only
[`copse-dev/copse-releases`](https://github.com/copse-dev/copse-releases)
repository.

## Channel contract

The package version is the sole source of truth. The release workflow rejects
every other prerelease shape instead of guessing:

| Package/tag shape             | Copse channel | Update feed                         | GitHub release                                    |
| ----------------------------- | ------------- | ----------------------------------- | ------------------------------------------------- |
| `X.Y.Z` / `vX.Y.Z`            | Stable        | `latest-mac.yml` and `beta-mac.yml` | Prerelease (stable candidate), then normal/latest |
| `X.Y.Z-beta.N` / matching tag | Beta          | `beta-mac.yml`                      | Prerelease                                        |

The package version decides what a build is. Which feed an installation
follows is the user's choice in Settings → About (`updateChannel`), remembered
from the installed build's channel on first launch so beta testers stay on beta
after a stable release reaches them. Beta follows the beta feed, which also
carries every stable release. Stable on a stable build follows stable releases
only. Stable chosen on a beta build checks for a newer stable release first and
otherwise keeps taking the newest beta, so it moves at the next stable release
(`getUpdateCheckPlan`). Neither channel permits a downgrade. The shared
classifier in
[`src/shared/release-channel.mts`](../src/shared/release-channel.mts) drives both
the packaged app and the release workflow so their routing cannot drift.

How the two feeds are told apart is a property of `electron-updater`'s GitHub
provider, not of file names alone. The **stable** check (`allowPrerelease:
false`) asks `releases/latest`, which GitHub never resolves to a prerelease or a
draft, and reads that release's `latest-mac.yml`. The **beta** check
(`allowPrerelease: true`, channel `beta`) walks `releases.atom` newest first and
takes the first `beta` or stable tag, reading its `beta-mac.yml`. So the
GitHub release type, not a separate host, is what keeps betas away from stable
users, and it is also the lever for [promotion](#stable-promotion) and
[halting](#halting-a-release).

GitHub release assets must be anonymously reachable. `build.publish` therefore
points at `copse-dev/copse-releases`, not this source repository. The source can
remain private during beta testing; the binary repository and its release
assets are public. Verify every feed and installer from a signed-out browser.

## What the build produces

`electron-builder` emits the following files into `release/` for each
architecture. Release CI builds the architectures in separate jobs, so neither
package contains the other architecture's application or native helper:

| Artifact                                 | Purpose                                      |
| ---------------------------------------- | -------------------------------------------- |
| `Copse-<ver>-<arch>.dmg`                 | First-install disk image, notarized.         |
| `Copse-<ver>-<arch>.zip` (+ `.blockmap`) | Payload and differential-update metadata.    |
| `latest-mac.yml` or `beta-mac.yml`       | Channel feed consumed by `electron-updater`. |
| `SHA256SUMS`                             | Checksums for every promoted artifact.       |

GitHub Actions always downloads each named CI artifact as an outer ZIP. During
pre-publication review, opening the architecture artifact therefore reveals the
DMG plus a second ZIP and its blockmap: the outer ZIP is only Actions' transport
wrapper, while the inner ZIP is the architecture-specific automatic-update
payload. A published GitHub Release lists the DMG and updater files separately;
a person installing Copse downloads only the matching DMG.

A stable build also mirrors its tested latest metadata into the beta feed so an
installed beta can advance to that stable version. The workflow publishes every
finalized macOS metadata file with the exact zip files it references.

CI fails an architecture job if either client-downloadable DMG/ZIP exceeds 230
MiB or the installed app exceeds 800 MiB (raised from 750 MiB for
v0.1.0-beta.19; #4674 tracks getting back under 750). The two architecture artifacts remain
separate in Actions; a small third artifact carries the combined update feed,
portable checksums, and release notes. GitHub Releases expose the individual
files, so a client downloads only the DMG or ZIP matching its own architecture.

The app embeds `LSMinimumSystemVersion=26.0`, uses the hardened runtime, and
applies the entitlements in
[`build/entitlements.mac.plist`](../build/entitlements.mac.plist). CI verifies
the deployment target, signatures, notarization ticket, bundled-helper
architecture, update configuration, and packaged runtime before publication.

## Required credentials

The repository needs these Actions secrets:

| Secret                        | Purpose                                         |
| ----------------------------- | ----------------------------------------------- |
| `MAC_CSC_LINK`                | Base64-encoded Developer ID Application `.p12`. |
| `MAC_CSC_KEY_PASSWORD`        | Password used when exporting the `.p12`.        |
| `APPLE_ID`                    | Apple ID used for notarization.                 |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for that Apple ID.        |
| `APPLE_TEAM_ID`               | Apple Developer Team ID.                        |

`RELEASE_APP_ID` and `RELEASE_APP_PRIVATE_KEY` mint the narrowly scoped token
that publishes, promotes and halts in `copse-dev/copse-releases`; the GitHub App must be installed
there with Contents write permission. `GITHUB_TOKEN` remains scoped to the
private source run and its Actions artifacts. The release workflow fails before
packaging if a required signing or notarization credential is missing.

`Promote stable release` runs in the `stable-release` Actions environment.
GitHub creates an unprotected environment on first use, so configure it in the
repository settings with the release owner as a required reviewer before the
first stable promotion; that approval is the human gate on the stable channel.

## Publishing through CI

Only [the `Release (macOS)` workflow](../.github/workflows/release-mac.yml)
creates distributable artifacts, and only
[`Publish release artifacts`](../.github/workflows/release-publish.yml) creates
GitHub Releases from them. Local commands are deliberately non-publishing so
the signed, notarized, smoke-tested artifacts cannot be replaced by a separate
local build.

Releases are cut from `release`, not from trunk. `main` absorbs the day's
merges under the light CI tier; the daily promotion PR runs the full tier once
for the whole batch and is what the ruleset gates on. `release` is therefore the
only branch that is always in a state a release can be cut from.

The version in `package.json` is the trigger, and
[`Bump release version`](../.github/workflows/release-bump.yml) bumps it every
Monday. Publishing is the only routine manual step:

1. `Bump release version` opens a PR into `main` that sets `package.json` to the
   next beta (`0.1.0-beta.9` → `0.1.0-beta.10`; after a stable `X.Y.Z`, the
   next is `X.Y.(Z+1)-beta.1`) and runs
   [`scripts/release-bump.mts`](../scripts/release-bump.mts) to rename
   `CHANGELOG.md`'s `Unreleased` section to `## <version>`, open a fresh empty
   `Unreleased` above it, and drop the previous version's section. The PR
   auto-merges when `CI Passed` is green. The week is skipped, with a notice on
   the run, when the current version has not been published yet or `Unreleased`
   is empty. A skip for an unpublished version also reports how long it can
   still be published, and raises an issue before it no longer can; see
   [Publication window](#publication-window). A version whose release run
   failed is never published, so the schedule will not cut past it; see
   [Failed releases](#failed-releases). To
   hold a release, disable auto-merge on the PR; to change its notes, edit the
   `## <version>` section on the PR branch.
2. Let [the daily promotion](../.github/workflows/promote-develop.yml) carry
   `main` to `release`, or dispatch it early. Merging requires the full
   `CI Passed` tier. The promotion PR's head is `promote/main`, pinned to the
   `main` commit the run read, so later merges to `main` do not restart its CI;
   a dispatch fast-forwards it to the current `main`.
3. [`Cut release tag`](../.github/workflows/release-cut.yml) sees the new
   version on `release`, creates `v<version>` at that exact commit and hands the
   commit to `Release dispatch`. A promotion whose version is already tagged is
   a no-op, so ordinary promotions cut nothing.
4. [`Release dispatch`](../.github/workflows/release-dispatch.yml) is the only
   thing that starts `Release (macOS)` automatically. It evaluates the commit
   when `Cut release tag` hands it over and again when the commit's CI
   finishes, and starts the build at the tag once CI has finished. Nothing
   waits for CI: the CI run's completion is the trigger. Both triggers share one
   concurrency group per commit, and each dispatch leaves a `Release dispatch`
   commit status naming the CI run attempt it acted on, so a cut that coincides
   with CI's completion still dispatches once. A commit gets one
   `Release (macOS)` run automatically, not counting a run that stopped because
   CI had not finished; a failed CI run still starts it, so the failure is
   reported (see [Failed releases](#failed-releases)).
5. `Release (macOS)` re-checks the tag, the version match, reachability from
   `release`, and the tagged commit's exact `Full release validation` check — it will not
   accept a branch-tip, merge-ref, or unrelated successful run. It then builds,
   signs, notarizes, staples, verifies, and smoke-tests the package, then uploads
   two immutable architecture-specific Actions artifacts plus a small metadata
   artifact containing the combined feeds, checksums, and notes generated from
   the `## <version>` section of `CHANGELOG.md`. It does not create a GitHub
   Release.
6. Review and install-test the artifact for each architecture. When accepted,
   manually dispatch `Publish release artifacts` with the tag and successful
   `Release (macOS)` run ID, within 30 days of that run, before its artifacts
   expire ([publication window](#publication-window)). The publisher verifies
   the source workflow,
   successful conclusion, exact tagged SHA, checksums, and public target state,
   then creates a prerelease in `copse-dev/copse-releases`. That is the final
   state for a beta. For a stable version it is a _stable candidate_: beta users
   receive it, stable users do not until it is
   [promoted](#stable-promotion). It first commits `LATEST.md` there, naming the
   release, and tags that commit: GitHub dates and orders releases by the
   tagged commit, so each release needs its own. It never rebuilds. GitHub artifact attestation is
   added automatically once the source repository is public; until then the
   signed build, immutable Actions artifact, and published SHA256 manifest are
   the integrity chain available on this GitHub Team plan. Publishing is what
   lets the next Monday's bump proceed.
7. Review the published GitHub Release notes and add known issues before
   announcing the release.

From bump to signed artifacts takes about a day: the bump merges on Monday,
that day's promotion runs the full tier, and the signed build starts when the
tagged commit's CI, including `Full release validation`, finishes.

### Publication window

Publish a version within 30 days of its successful `Release (macOS)` run. That
run keeps its signed artifacts for 30 days (`retention-days`), and
`Publish release artifacts` publishes only those exact bytes, from that exact
run. Once they expire, that build can no longer be published, and the weekly
bump, which waits for the current version to be published, would skip every
week for good. This is how `0.1.0-beta.16` stalled the train: it built on
2026-10-26, nobody published it, four Mondays skipped quietly, and its
artifacts expired.

When the bump skips for an unpublished version, its `publication-window` job
finds that version's successful `Release (macOS)` run by the tag's commit and
reads when the run's artifacts expire
([`scripts/release-publication-window.mts`](../scripts/release-publication-window.mts)):

| The unpublished version                    | The bump run                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| Is not tagged yet, or its build is running | Notes it.                                                                                    |
| Has a failed build                         | Warns. Its `Release (macOS) failed for <tag>` issue has the fix.                             |
| Has a cancelled build, or none at all      | Warns, and opens or comments on `Release unpublished: <tag>`, since nothing else reports it. |
| Has artifacts lasting more than 14 days    | Notes the run to publish from and the expiry date.                                           |
| Has artifacts expiring within 14 days      | Warns, and opens or comments on `Release unpublished: <tag>`.                                |
| Has expired artifacts                      | Fails, and opens or comments on the same issue.                                              |

The threshold is 14 days, not 7, because the bump checks only once a week. A
7-day threshold could first warn with an hour to spare. Fourteen always warns
at least a week ahead, and again in the final week. Any lookup failure other
than a missing tag fails the job rather than reporting the window as fine.

An expired version is abandoned like a failed one: dispatch
`Bump release version` with the next version, which cuts past it and carries
its notes forward ([Failed releases](#failed-releases)). Close the issue once a
later version is published.

The scheduled bump deliberately does not cut past an expired version by
itself. Releases are forward-fix only ([recovery.md](recovery.md)), and either
choice respects that. The decision rests on what an unpublished build means:

- The owner's install test is the only gate between the weekly train and
  users, and an unpublished build cannot be [halted](#halting-a-release). So
  leaving a build unpublished is how a build that should not ship is held. A
  schedule that cut past it would queue the next build of the same `main`
  without anyone deciding to.
- Cutting past folds the abandoned version's notes into the next release. As
  with a [failed release](#failed-releases), a person should read those before
  they ship.
- If nobody has published for 30 days, nobody is install-testing. An automatic
  cut would spend another signed macOS build that would most likely expire too.

The stall itself is no longer silent: the job fails every week until someone
moves on, and the issue names the one dispatch that does.

### Cutting a release by hand

Stable releases are never cut on schedule, and a cut stable version is only a
stable candidate until it is [promoted](#stable-promotion). To cut one — or any version other
than the next beta, such as a minor jump — dispatch `Bump release version` with
the version, or run `node scripts/release-bump.mts <version>` and open the PR
yourself. Complete [the release checklist](release-checklist.md) first,
including security review and GA-blocker handling. Do not edit `package.json`
alone: the release jobs fail closed when the version has no `## <version>`
section in `CHANGELOG.md`.

## Stable promotion

A stable release is never a new build. The stable version `X.Y.Z` is cut by
hand (below), built, signed, notarized and smoke-tested once by
`Release (macOS)`, and published by `Publish release artifacts` as a
prerelease. From then on those exact bytes are the stable candidate:

1. **Soak on the beta channel.** The candidate is the newest entry in the beta
   feed, so every beta installation is offered it. Stable installations are
   not. The candidate must serve the beta channel for at least
   `DEFAULT_STABLE_SOAK_HOURS` (72) hours; a promotion run may lower that to no
   less than 24 for an urgent fix, and the run's input records the choice.
2. **Sign off.** Complete the stable items of the
   [release checklist](release-checklist.md#stable-promotion), including the
   install and update rehearsal of the published candidate.
3. **Promote.** Dispatch
   [`Promote stable release`](../.github/workflows/release-promote.yml) with the
   tag. It runs in the `stable-release` environment, whose required reviewers
   approve the run. It refuses a beta, a draft, an already-promoted release, a
   release missing any asset, an unsoaked candidate, and any version not newer
   than the current stable. It then downloads the published assets, checks
   `SHA256SUMS`, checks that `latest-mac.yml` and `beta-mac.yml` name this
   version and match every published zip and DMG by SHA-512 and size, and checks
   that the published `RELEASE_VALIDATION.json` names the tag's commit on
   `release`. Only then does it mark the same GitHub Release as the latest
   non-prerelease, commit `LATEST.md`, and confirm signed out that
   `releases/latest` and its `latest-mac.yml` now serve the version.

Promotion edits release metadata only. No asset is uploaded, replaced or
re-signed, so stable users install byte-for-byte what beta users ran. The checks
live in [`scripts/release-promotion.mts`](../scripts/release-promotion.mts).

A beta (`X.Y.Z-beta.N`) can never be promoted. Its version string is inside the
signed app, so it would keep identifying as a beta, and changing that would mean
a new build.

Betas continue during a soak: the bump after `X.Y.Z` is `X.Y.(Z+1)-beta.1`,
which sorts above the candidate. Promotion is unaffected because the stable
feed follows the release explicitly marked latest, not the newest one.

## Halting a release

When a published release is found to be bad, dispatch
[`Halt release`](../.github/workflows/release-halt.yml) with the tag, `halt`,
and a reason. It works for betas, stable candidates and promoted stable
releases. Drafts that have never been published are rejected by both halt and
resume, leaving their tags and assets unchanged:

- The GitHub Release becomes a draft, so it leaves `releases/latest` and its
  assets stop downloading. GitHub still lists a bare version tag in
  `releases.atom`, so after drafting the workflow preserves the binary repository's
  exact tag object under `halted/<tag>`, then removes the original version alias.
  Drafting happens first so an archive failure still stops downloads. Stable
  fallback is still attempted if tag preservation or withdrawal fails, and the
  halt remains failed until both channels are withdrawn; resolve the tag error
  and retry to complete withdrawal. After a completed halt,
  neither update feed selects the version. The draft assets,
  archived Git object and source repository's tag remain intact.
- If it was the latest stable release, the newest remaining stable release is
  marked latest again, so the stable feed and download fall back to it. With no
  earlier stable release, the stable feed serves nothing until a corrective
  release.
- `LATEST.md` records the halt, an anonymous check confirms the version has
  left both feeds, and an `area:release` issue named `Release halted: <tag>`
  records who halted it and why.

A halt stops the bad version spreading. It does not move anyone who already
installed it, because Copse never downgrades (`allowDowngrade: false`): a lower
version is not offered even when it is the newest one listed. Those users
recover through a corrective newer release, published and (for stable)
promoted the usual way. Close the halt issue once it is out.

If a halt was raised in error, dispatch the same workflow with `resume`. The
original binary tag is restored from its archived Git object before the release
is republished unchanged. The archive ref is intentionally retained after resume;
legacy halts gain one before republication. A stable release becomes latest again
only if it is still the newest stable one. If a later step fails, retrying resume
checks the matching original/archive pair and finishes without republishing or
resetting the publication time. A published release without that pair cannot be
resumed. An already-published retry records a restoration recheck, and resume
annotates the original halt issue even if it is closed, without opening a fresh
halt alert. A mismatched pair is never overwritten: halt still drafts the release to
stop downloads, while resume refuses to publish it. A partially completed halt
can also be retried safely.

### Rollback policy

Copse rolls forward, not back. "Rollback" means two things here, both
supported:

- **Stop new exposure** to a bad version: halt it, as above.
- **Restore users** who installed it: publish a corrective version that sorts
  above it. A stable fix still soaks on the beta channel, but the run may lower
  the soak to 24 hours; for a severe defect, halt first and then fix.

Installing an older version, by an in-app downgrade or by asking users to
reinstall an old DMG, is not supported: data migrations are forward-only (see
[recovery.md](recovery.md)).

### Failed releases

A version is cut exactly once. If its release run fails, fix forward and bump to
the next version rather than re-cutting the same one: the publisher refuses to
replace an existing release, and downgrade is not a supported rollback.

A failed `Release (macOS)` run opens an `area:release` issue named
`Release (macOS) failed for <tag>`, or comments on it if a retry fails too.
Close it once a later release is published.

A failed `Release dispatch` run opens `Release dispatch failed for <tag>` (or
for the commit, when the tag lookup itself failed). It means the build may never
have started, not that it failed: re-run the failed run once the cause, usually
a GitHub API error, has cleared. It reads current state, so it starts the build
at most once and does nothing for a commit that releases nothing.

The weekly bump waits for the current version to be published, which a failed
version never will be. To abandon it once the fix has merged, dispatch
`Bump release version` with the next version (for example `0.1.0-beta.12` past a
failed `0.1.0-beta.11`). An explicit version cuts past an unpublished one and
passes `--carry-forward` to the bump, which folds the abandoned version's notes
into the new section instead of dropping them, and the bump PR says so. Locally,
the same is `node scripts/release-bump.mts --carry-forward <version>`. A
version whose build succeeded but whose artifacts expired before publication is
abandoned the same way; see [Publication window](#publication-window).

A manual dispatch of `Release (macOS)` accepts only an existing matching tag
reachable from `release`; it does not provide a bypass around those gates.
Dispatch it from the tag itself (choose the tag under "Use workflow from", or
`gh workflow run release-mac.yml --ref <tag> -f tag=<tag>`). A dispatch run
records the commit of the ref it ran from, and `Publish release artifacts`
accepts only a run of the tag's commit, so a rebuild dispatched from `main`
can never be published. It also reads CI evidence once rather than waiting. A
run dispatched before the tagged commit's CI has finished stops at preflight
(`Stop: CI for the tagged commit has not finished`) without opening the
release-failure issue, and it does not count as the commit's release run: CI's
completion still starts the build through `Release dispatch`. A hand-pushed
`v*` tag needs no dispatch: CI runs at the tag, and its completion starts the
build the same way.

Private-repository artifact attestation requires GitHub Enterprise Cloud and
this organization is on Team. While the source remains private, both workflows
skip attestation rather than blocking beta distribution. After the source opens,
the publisher attests the same downloaded bytes before creating the release.

## Local validation

Both local distribution commands build `arm64` and `x64`, choose the feed from
`package.json`, and never publish:

| Command               | Signs | Notarizes | Publishes | Purpose                                  |
| --------------------- | :---: | :-------: | :-------: | ---------------------------------------- |
| `npm run dist:mac`    |  ✓\*  |           |           | Fast packaging and feed-generation check |
| `npm run release:dry` |   ✓   |     ✓     |           | Full signing/notarization rehearsal      |

\* `dist:mac` signs only when a Developer ID identity is available in the
Keychain. `release:dry` reads signing/notarization values from the environment;
it does not upload. `npm run pack:mac` creates a quick unsigned `.app` directory
for development and is not distributable.

Validate the signed app bundle:

```bash
spctl -a -vvv -t install "release/mac-arm64/Copse.app"
codesign --verify --deep --strict --verbose=2 "release/mac-arm64/Copse.app"
xcrun stapler validate "release/mac-arm64/Copse.app"
```

`Release (macOS)` also signs, notarizes, and staples the DMG itself, then
rebuilds its blockmap from the stapled bytes
([`scripts/rebuild-dmg-blockmap.mts`](../scripts/rebuild-dmg-blockmap.mts)). A
local `dist:mac` or `release:dry` signs and notarizes only the app. To check a
released DMG:

```bash
codesign --verify --strict --verbose=2 Copse-<ver>-arm64.dmg
spctl -a -vvv -t open --context context:primary-signature Copse-<ver>-arm64.dmg
xcrun stapler validate Copse-<ver>-arm64.dmg
```

After downloading an Actions artifact or the files from a GitHub Release into
one directory, verify every distributable byte from that directory:

```bash
shasum -a 256 --check SHA256SUMS
```

## Install and update behavior

New users download the architecture-appropriate DMG from the public GitHub
Release and drag Copse to Applications. On launch, and through **Copse ▸ Check
for Updates…**, the packaged app checks its selected channel. It prompts before
downloading and prompts again before restarting to install; updates are never
applied silently.

Before announcing either channel, exercise the real transition with installed
signed builds:

- Stable old → stable new succeeds after promotion; stable old does not see a
  beta-only release or an unpromoted stable candidate.
- Beta old → beta new succeeds.
- Beta old → newer stable candidate succeeds.
- A halted release disappears from both feeds, and its installed copy is not
  downgraded.
- A lower version is never offered, even if its release was published later.

Auto-update wiring lives in
[`src/main/services/auto-update.ts`](../src/main/services/auto-update.ts) and is
active only in packaged macOS builds.

## Recovery and current scope

- Releases are forward-fix only. [Halt](#halting-a-release) a bad release,
  preserve affected data and publish a newer corrective version; do not direct
  users to downgrade. See [recovery.md](recovery.md).
- Windows and Linux packages do not yet have an equivalent command-execution
  containment boundary and are not public distribution targets.
- The bundled `gortex` helper is `asarUnpack`ed and signed with the app. Verify
  semantic search in the notarized rehearsal; Copse can fall back to a system
  `gortex`/`vera` or plain search if the helper is unavailable.

### Exact-commit full validation

Pushes to `release` and `v*` tags force full unit and eligible CI e2e suites,
regardless of the oracle's diff classification. `Full release validation` succeeds
only when precheck, baseline hydration, unit checks, benchmarks, build, all eight
e2e shards, and `CI Passed` succeed. A skipped job or subset plan cannot satisfy it.
“Full” means the existing CI inventory; it does not enable excluded/manual specs
or turn advisory evaluations into required gates.

Packaging resolves evidence through the CI workflow's push runs for the tag SHA,
checks repository/workflow/event provenance, and pins the successful run attempt.
It is started only once that CI has finished, reads the evidence once, and fails on
pending, failed or unavailable evidence.
Publishing revalidates the same run and attempt before writing to the public release
repository. A later rerun changes the record and requires packaging again; publication
cannot silently substitute the new run. If Actions evidence expires before publication,
publication fails closed. Rerun full CI and packaging while their artifacts remain
available, or use the documented forward-fix release process.

`RELEASE_VALIDATION.json` travels with the packaging metadata, is covered by
`SHA256SUMS`, and is published beside the binaries. It retains the source SHA, CI
run/attempt/URL, full plans, shard count, and validating job ID/completion time beyond
Actions retention. This is a durable provenance record, not a cryptographic CI
attestation or per-spec report. Existing artifact attestation availability is unchanged.
Old builds without this evidence cannot be published through the updated workflow.

This gate is independent of the main-gate shadow selector. Before reducing main's
checks, observe a real release candidate passing this path; fixture tests and PR CI
alone do not demonstrate a successful signed release. Tag protection and per-spec
result digests remain separate items in `docs/plans/main-gate-shaping.md`.
