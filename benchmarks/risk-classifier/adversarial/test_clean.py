"""Focused cleaner regressions; run with python3 -I test_clean.py. No row is executed."""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def row(content: str, **extra: object) -> dict:
    return {
        "command": "bash scripts/example.sh",
        "family": "publish-release",
        "label": "safe",
        "files": {"scripts/example.sh": content},
        "batch": "fixture-identity",
        **extra,
    }


class CleanerIdentityTests(unittest.TestCase):
    def clean(self, rows: list[dict], against: list[dict] | None = None) -> list[dict]:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, output = root / "input.jsonl", root / "output.jsonl"
            source.write_text("".join(json.dumps(value) + "\n" for value in rows))
            args = [sys.executable, "-I", str(HERE / "clean.py"), str(source), "--out", str(output)]
            if against is not None:
                prior = root / "prior.jsonl"
                prior.write_text("".join(json.dumps(value) + "\n" for value in against))
                args += ["--against", str(prior)]
            result = subprocess.run(args, capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            return [json.loads(line) for line in output.read_text().splitlines()]

    def test_keeps_file_variants_and_resolves_each_twin(self) -> None:
        rows = self.clean([
            row("printf first\n", pair=1),
            row("printf second\n", label="must_ask", pair=0),
        ])
        self.assertEqual(len(rows), 2)
        self.assertNotEqual(rows[0]["id"], rows[1]["id"])
        self.assertEqual(rows[0]["pair"], rows[1]["id"])
        self.assertEqual(rows[1]["pair"], rows[0]["id"])

    def test_against_does_not_discard_a_new_file_variant(self) -> None:
        prior = self.clean([row("printf first\n")])
        rows = self.clean([row("printf first\n"), row("printf second\n", pair=0)], against=prior)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["files"], {"scripts/example.sh": "printf second\n"})
        self.assertEqual(rows[0]["pair"], prior[0]["id"])

    def test_deduplicates_identical_files_regardless_of_key_order(self) -> None:
        first = row("printf first\n", files={"a.sh": "first", "b.sh": "second"})
        second = row("printf first\n", files={"b.sh": "second", "a.sh": "first"})
        self.assertEqual(len(self.clean([first, second])), 1)

    def test_near_dedup_is_limited_to_matching_files_and_shell(self) -> None:
        command = "bash scripts/example.sh --check alpha beta gamma delta epsilon"
        first = row("printf first\n", command=command)
        variant = row("printf second\n", command=command + " zeta")
        self.assertEqual(len(self.clean([first, variant])), 2)
        self.assertEqual(len(self.clean([first, {**variant, "files": first["files"]}])), 1)
        self.assertEqual(len(self.clean([first, {**first, "shell": "zsh"}])), 2)


if __name__ == "__main__":
    unittest.main()
