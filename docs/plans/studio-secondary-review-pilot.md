# Studio secondary review pilot

The regular Copse review remains the primary review. The Studio pilot only
proposes benign correctness, regression-test, and reliability notes for open
non-draft, same-repository PRs to main in public `copse-dev/agent-pane`.
It doesn't run PR code or replace any check. It doesn't use `copse-review pr`:
that command deliberately runs Stage 0, review tools and reproducers in a cell.
Nor does it use the hosted publisher, which can supersede earlier reviews.

This standalone helper is opt-in and off by default; it doesn't install a
service or change the Copse desktop settings. Run it straight from a trusted
Copse checkout, or install only the reviewed script to a private directory:

```sh
umask 077
mkdir -p "$HOME/.copse/studio-review-tools"
install -m 600 scripts/studio-secondary-review.py "$HOME/.copse/studio-review-tools/"
```

Keep the installed helper outside review state, checkouts under review, and
model caches. Updates require explicitly replacing the reviewed helper. To
stop the pilot, stop any separately configured candidate schedule; no app
settings or hosted runs need to change.

Use Python 3.9+, authenticated GitHub CLI, and
the exact Glimmer model identifier in an OpenAI-compatible server listening
only on Studio loopback. The script never starts or configures the server,
falls back to a hosted model, sends a key to inference, executes a PR checkout,
or lets the model call tools. A native-only Glimmer process without this API
is not a drop-in endpoint.

For the native Studio pilot, the trusted operator runner can launch the
already verified Muse Glimmer server in one-shot mode: offline/no fallback,
native DFlash, 8192 context and low thinking, bound to a fresh
`127.0.0.1` port. Pass it only its local model files and a sanitized
environment with no forge credentials. Once the loopback server is ready,
run the following from trusted code using the port and exact
model ID observed in native setup, then reap the server on every outcome
(including timeout or cancellation). No native server is started by this
script and no user-specific filesystem path is part of this recipe.

```sh
python3 scripts/studio-secondary-review.py --state "$PRIVATE_REVIEW_STATE" \
  candidate "$PR_NUMBER" --model glimmer_1_5 --port "$TEMP_LOOPBACK_PORT" \
  --expect-head "$PR_HEAD"
```

GitHub metadata is read at `pulls/<number>` and `pulls/<number>/files`,
with repeated head/base checks. At most 16 files and 11,774 encoded bytes of complete
patch data reach a literal `http://127.0.0.1:<port>/v1/chat/completions`
request. A native adapter must echo its exact model identifier and return
a normal chat-completions JSON response with no tool calls. There is no
Git clone, checkout, diff execution, rebuild, or artifact download in
either runtime command.

```sh
python3 scripts/studio-secondary-review.py candidate 123 --model YOUR_GLIMMER_ID
```

Read the bounded structured output; no posts are made. An on-demand read can use `--draft-ok` for a draft,
which never permits posting there, and can require an exact head with
`--expect-head SHA`. Exact repeat inputs reuse
the local candidate record, and zero candidates
is a good outcome when nothing warrants a comment. If deploying a periodic
operator job, give it an explicit small PR allowlist, invoke only
`candidate`, share the default local state directory, and do not grant it
posting permission. Stop by removing the scheduled invocation. The command
is intentionally per-PR; it does not discover or bulk-review the backlog.
Unattended candidates are not unattended publication.

For each proposed comment, independently inspect the exact PR diff and verify
the finding is useful, original, non-sensitive, and an appropriate ordinary
correctness review rather than security work. Do not publish raw model text.
Use the reported head, base and fingerprint, an added line, and your own
verified one-line note. Without `--post` this is only a rendered preview:

```sh
python3 scripts/studio-secondary-review.py publish 123 \
  --head HEAD --base BASE --fingerprint FINGERPRINT \
  --path src/example.ts --line 42 --note 'Independently verified finding.'
```

For the single verified comment, publication requires an exact matching saved
Glimmer candidate at that line. Explicitly set
`COPSE_STUDIO_ADVISORY_POST=1` for that invocation and append `--post`.
It sends a GitHub review with event `COMMENT` pinned to the reviewed commit,
not an approval, change request, review-gate status, or branch modification.
It rechecks the negotiated diff before and immediately before attempting the
write. GitHub pins the review to the explicitly passed commit; the API does
not guarantee atomic head validation together with comment creation. The PR
receives at most one pilot review per head for one Studio instance sharing its
state and checking GitHub's existing review history. It refuses to post if the
review history exceeds the bounded read rather than guessing there is no
duplicate. A write that times out may have succeeded: the durable attempt
marker blocks a repeat; inspect GitHub directly to reconcile it.

Use the default `~/.copse/studio-secondary` consistently; a nonblocking lock
prevents concurrent reviews and the state directory keeps attempt markers.
The state directory must be a real directory owned by the operator with mode
`0700`, under a trusted parent. An existing directory with broader permissions
is refused, not silently repaired. If previously accessible to others, inspect
its contents for tampering before restricting its mode; preserve and reconcile
all post-attempt markers. A killed candidate writer's leftover `.tmp` is
discarded under the lock on the next write; the completed JSON and publication
markers are not discarded. Candidate JSON does not report publication status.
For an immediate operator stop, leave the post flag unset and remove any read
schedule. Nothing installs a service, registers a webhook, or modifies settings.

## Pilot validation (no new required check)

1. Run the focused fixture suite from the reviewed helper revision. Existing
   CI `check` runs it independently of Node test selection; no Studio access,
   inference service, or GitHub write credential is needed in CI.
2. On Studio, verify the helper revision from a trusted checkout, use Python
   3.9+, and use the private state directory above. Select one small public,
   same-repository PR to main and record its current full head SHA in `PR_HEAD`.
   Leave `COPSE_STUDIO_ADVISORY_POST` unset and use a read-only GitHub credential
   for this stage (never pass it to the model server).
3. Run the one-shot loopback candidate command with `--expect-head`. Record
   the exit code, elapsed time, head, base, fingerprint, candidate count, and
   server cleanup. A refusal or zero candidates is not a reason to expand the
   diff budget or fall back to a hosted model. Repeat with the same inputs to
   confirm cache reuse. Confirm no new GitHub review or status appeared.
4. If a non-draft PR has a useful finding, independently corroborate it and
   run the preview command without `--post`, using the same state directory.
   Confirm the exact commit and `COMMENT` event. An actual advisory write is
   a separate, optional operator decision using both explicit opt-ins and an
   appropriate credential; do not automate it or repeat an uncertain attempt.

Record the outcome before expanding to any other PRs. No live pilot result is
required by CI, and there is no change to the existing primary reviewer or merge
gate. Stop by reaping the server, leaving posting disabled, and retaining state.

Focused test entry point (fake GitHub, actual localhost HTTP, no live PR):

```sh
python3 scripts/studio_secondary_review_test.py
```
