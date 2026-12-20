import copy
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("studio-secondary-review.py")
spec = importlib.util.spec_from_file_location("studio", SCRIPT)
s = importlib.util.module_from_spec(spec)
spec.loader.exec_module(s)
HEAD, BASE = "a" * 40, "b" * 40
MODEL = "muse-glimmer-test"
PATH = "src/output.ts"
CANDIDATE = {"kind": "correctness", "path": PATH, "line": 3,
             "issue": "The empty response uses the prior value.",
             "validation": "Compare the empty branch with the default value in the caller."}
META = {"number": 42, "state": "open", "draft": False, "changed_files": 1,
        "additions": 1, "deletions": 1,
        "head": {"sha": HEAD, "repo": {"full_name": s.REPO, "private": False}},
        "base": {"sha": BASE, "ref": "main", "repo": {"full_name": s.REPO, "private": False}}}
FILES = [{"filename": PATH, "additions": 1, "deletions": 1,
          "patch": "@@ -2,2 +2,2 @@\n export function start() {\n-  return null\n+  return previous"}]


class Fake:
    def __init__(self):
        self.meta, self.files = copy.deepcopy(META), copy.deepcopy(FILES)
        self.reviews = []
        self.posts = []
        self.uncertain = False
        self.move_on_reviews = False

    def __call__(self, path, *, data=None):
        if data is not None:
            self.posts.append(data)
            if self.uncertain:
                raise s.Refused("simulated transport uncertainty")
            return {"id": 91, "state": "COMMENTED", "commit_id": data["commit_id"],
                    "body": data["body"]}
        if "/files?" in path:
            return self.files
        if "/reviews?" in path:
            if self.move_on_reviews:
                self.meta["head"]["sha"] = "d" * 40
            return self.reviews
        return self.meta


class Cases(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.state = Path(tmp.name)
        self.github = Fake()
        self.scope = s.snapshot(42, self.github)
        s.record_candidates(self.state, self.scope, MODEL, [CANDIDATE])

    def publish(self, **options):
        args = (42, (self.scope.head, self.scope.base, self.scope.fingerprint),
                PATH, 3, CANDIDATE["issue"], self.state)
        return s.publish(*args, api=self.github, **options)

    def test_scope_counts_and_added_anchors(self):
        self.assertEqual({3: "  return previous"}, self.scope.anchors[PATH])
        self.assertEqual((HEAD, BASE), self.scope[1:3])

    def test_closed_draft_fork_private_or_non_main(self):
        for where, key, replacement in [
            (None, "state", "closed"), (None, "draft", True),
            ("head", "repo", {"full_name": "fork/cop", "private": False}),
            ("base", "repo", {"full_name": s.REPO, "private": True}),
            ("base", "ref", "release"),
        ]:
            with self.subTest(where=where, key=key):
                self.github.meta = copy.deepcopy(META)
                target = self.github.meta[where] if where else self.github.meta
                target[key] = replacement
                with self.assertRaises(s.Refused):
                    s.snapshot(42, self.github)

    def test_explicit_draft_candidate_never_grants_publish(self):
        self.github.meta["draft"] = True
        self.assertEqual(self.scope, s.snapshot(42, self.github, draft_ok=True))
        with patch.dict(os.environ, {"COPSE_STUDIO_ADVISORY_POST": "1"}):
            with self.assertRaisesRegex(s.Refused, "non-draft"):
                self.publish(post=True)
        self.assertEqual([], self.github.posts)

    def test_truncated_binary_malformatted_and_oversize(self):
        for value in (
            None,
            "+missing header",
            "@@ -2,2 +2,2 @@\n export function start() {\n-  return null\n+" + "a" * s.INPUT_BYTES,
        ):
            with self.subTest(value=str(value)[:20]):
                self.github.files[0]["patch"] = value
                with self.assertRaises(s.Refused):
                    s.snapshot(42, self.github)

    def test_exact_candidate_schema_and_empty_result(self):
        self.assertEqual([CANDIDATE], s.validate({"candidates": [CANDIDATE]}, self.scope))
        self.assertEqual([], s.validate({"candidates": []}, self.scope))
        for changes in ({"line": 2}, {"line": True}, {"kind": "exploit"},
                        {"issue": "<img>"}, {"issue": "link @someone"},
                        {"issue": "see https://foo.test"}, {"validation": "a\nb"},
                        {"extra": "bad"}):
            with self.subTest(changes=changes):
                with self.assertRaises(s.Refused):
                    s.validate({"candidates": [{**CANDIDATE, **changes}]}, self.scope)

    def test_dry_run_cannot_write_and_off_by_default(self):
        with patch.dict(os.environ, {"COPSE_STUDIO_ADVISORY_POST": "1"}):
            result = self.publish()
            self.assertTrue(result["dry_run"])
            self.assertEqual("COMMENT", result["review"]["event"])
            self.assertEqual(HEAD, result["review"]["commit_id"])
        with patch.dict(os.environ, {"COPSE_STUDIO_ADVISORY_POST": "0"}):
            with self.assertRaisesRegex(s.Refused, "disabled"):
                self.publish(post=True)
        self.assertEqual([], self.github.posts)

    def test_exact_advisory_comment_and_local_idempotency(self):
        with patch.dict(os.environ, {"COPSE_STUDIO_ADVISORY_POST": "1"}):
            result = self.publish(post=True)
            self.assertTrue(result["posted"])
            self.assertEqual(91, result["review_id"])
            with self.assertRaisesRegex(s.Refused, "already attempted"):
                self.publish(post=True)
        self.assertEqual(1, len(self.github.posts))
        self.assertEqual({"event", "body", "commit_id"}, set(self.github.posts[0]))

    def test_no_result_cannot_post(self):
        s.record_candidates(self.state, self.scope, MODEL, [])
        with patch.dict(os.environ, {"COPSE_STUDIO_ADVISORY_POST": "1"}):
            with self.assertRaisesRegex(s.Refused, "no matching Glimmer candidate"):
                self.publish(post=True)
        self.assertEqual([], self.github.posts)

    def test_remote_duplicate_and_incomplete_history(self):
        with patch.dict(os.environ, {"COPSE_STUDIO_ADVISORY_POST": "1"}):
            for reviews in ([{"body": self.publish()["review"]["body"]}], [{}] * 100):
                self.github.reviews = reviews
                with self.assertRaises(s.Refused):
                    self.publish(post=True)
        self.assertEqual([], self.github.posts)

    def test_head_base_and_diff_mutation_invalidate(self):
        for where in ("head", "base", "patch"):
            with self.subTest(where=where):
                self.github.meta, self.github.files = copy.deepcopy(META), copy.deepcopy(FILES)
                if where == "patch":
                    self.github.files[0]["patch"] += " "
                else:
                    self.github.meta[where]["sha"] = "d" * 40
                with self.assertRaisesRegex(s.Refused, "stale"):
                    self.publish()
        self.assertEqual([], self.github.posts)

    def test_move_during_publish_and_uncertain_write(self):
        with patch.dict(os.environ, {"COPSE_STUDIO_ADVISORY_POST": "1"}):
            self.github.move_on_reviews = True
            with self.assertRaisesRegex(s.Refused, "changed"):
                self.publish(post=True)
            self.assertEqual([], self.github.posts)
            self.github.meta = copy.deepcopy(META)
            self.github.move_on_reviews, self.github.uncertain = False, True
            with self.assertRaisesRegex(s.Refused, "uncertainty"):
                self.publish(post=True)
            with self.assertRaisesRegex(s.Refused, "already attempted"):
                self.publish(post=True)
        self.assertEqual(1, len(self.github.posts))

    def test_single_concurrency_lock(self):
        with s.operator_lock(self.state):
            with self.assertRaisesRegex(s.Refused, "already running"):
                with s.operator_lock(self.state):
                    self.fail("second competitor acquired lock")

    def test_stale_candidate_temporary_recovers_without_clearing_attempt(self):
        source, _, _ = s.saved_candidates(self.state, self.scope)
        temporary = source.with_suffix(".tmp")
        temporary.write_text("partial record from killed process")
        attempt = self.state / f"post-42-{HEAD}"
        attempt.write_text("attempted\n")
        with s.operator_lock(self.state):
            result = s.record_candidates(self.state, self.scope, MODEL, [CANDIDATE])
        self.assertEqual(result, json.loads(source.read_text()))
        self.assertNotIn("posted", result)
        self.assertEqual(0o600, source.stat().st_mode & 0o777)
        self.assertFalse(temporary.exists())
        self.assertEqual("attempted\n", attempt.read_text())
        with patch.dict(os.environ, {"COPSE_STUDIO_ADVISORY_POST": "1"}):
            with self.assertRaisesRegex(s.Refused, "already attempted"):
                self.publish(post=True)
        self.assertEqual([], self.github.posts)

    def test_state_directory_created_private_and_unsafe_state_refused(self):
        state = self.state / "new"
        with s.operator_lock(state):
            self.assertEqual(0o700, state.stat().st_mode & 0o777)
        for mode in (0o750, 0o707, 0o755):
            with self.subTest(mode=mode):
                state.chmod(mode)
                with self.assertRaisesRegex(s.Refused, "mode 0700"):
                    with s.operator_lock(state):
                        self.fail("unsafe state acquired lock")
                self.assertEqual(mode, state.stat().st_mode & 0o777)
        state.chmod(0o700)
        alias = self.state / "alias"
        alias.symlink_to(state, target_is_directory=True)
        with self.assertRaisesRegex(s.Refused, "real directory"):
            with s.operator_lock(alias):
                self.fail("symlink acquired lock")
        with patch.object(s.os, "geteuid", return_value=os.geteuid() + 1):
            with self.assertRaisesRegex(s.Refused, "owned by the operator"):
                with s.operator_lock(state):
                    self.fail("foreign state acquired lock")

    def test_cli_to_real_loopback_without_model_tools_or_github_writes(self):
        trap = self.state / "gh"
        canned = json.dumps(META)
        files = json.dumps(FILES)
        trap.write_text(f"""#!{sys.executable}
import sys
if '--method' in sys.argv:
    sys.exit('unexpected write')
print({files!r} if '/files?' in sys.argv[-1] else {canned!r})
""")
        trap.chmod(0o700)
        logged = []
        class Local(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_POST(self):
                logged.append((self.path, self.headers.get("Authorization"),
                               json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                msg = {"model": MODEL, "choices": [{"finish_reason": "stop", "message": {
                    "content": json.dumps({"candidates": [CANDIDATE]})}}]}
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(msg).encode())
        with HTTPServer(("127.0.0.1", 0), Local) as server:
            worker = threading.Thread(target=server.handle_request, daemon=True)
            worker.start()
            cmd = [sys.executable, str(SCRIPT), "--state", str(self.state / "cli"), "candidate", "42",
                   "--model", MODEL, "--port", str(server.server_port)]
            run = subprocess.run(cmd, text=True, capture_output=True, check=True, timeout=15,
                                 env={**os.environ, "PATH": str(self.state) + os.pathsep + os.environ["PATH"]})
            worker.join(timeout=5)
        # The server is gone; exact repeat must use the saved candidate, not inference.
        cached = subprocess.run(cmd, text=True, capture_output=True, check=True, timeout=15,
                                env={**os.environ, "PATH": str(self.state) + os.pathsep + os.environ["PATH"]})
        self.assertEqual(json.loads(run.stdout), json.loads(cached.stdout))
        self.assertNotIn("posted", json.loads(run.stdout))
        self.assertEqual([CANDIDATE], json.loads(run.stdout)["candidates"])
        path, auth, body = logged[0]
        self.assertEqual("/v1/chat/completions", path)
        self.assertIsNone(auth)
        self.assertEqual("low", body["reasoning_effort"])
        self.assertNotIn("tools", body)
        self.assertNotIn("tool_choice", body)


if __name__ == "__main__":
    unittest.main()
