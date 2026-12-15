#!/usr/bin/env python3
"""Unit tests for todo_tree.py [spec:] / [track:] / duplicate validation."""
from __future__ import annotations

import io
import subprocess
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

import todo_tree


class TodoTreeSpecValidationTest(unittest.TestCase):
    def _run_status(self, root: Path, tree_text: str) -> str:
        tree = root / "TODO_TREE.md"
        archive = root / "TODO_TREE_ARCHIVE.md"
        tree.write_text(tree_text, encoding="utf-8")
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = todo_tree.cmd_status(tree, archive, stale_mins=60)
        self.assertEqual(rc, 0)
        return buf.getvalue()

    def test_valid_tracked_spec_produces_no_warnings(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            (root / ".gitignore").write_text("/runs/\nTODO_TREE.md\n", encoding="utf-8")
            spec = root / "experiments" / "exp-1" / "SPEC.yaml"
            spec.parent.mkdir(parents=True, exist_ok=True)
            spec.write_text("id: exp-1\ntrack: 2b-mini-vla\n", encoding="utf-8")

            out = self._run_status(
                root,
                (
                    "## [OPEN] Topic `[id: t1]` `[opened: 2026-12-14]` `[iwe: Work/Demo]`\n"
                    "- [OPEN] Run exp 1 `[id: exp-1]` `[spec: experiments/exp-1/SPEC.yaml]`\n"
                ),
            )
            self.assertNotIn("[WARNINGS", out)

    def test_detects_missing_gitignored_conflicting_track_and_duplicates(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            (root / ".gitignore").write_text("/runs/\nTODO_TREE.md\n", encoding="utf-8")

            ignored_spec = root / "runs" / "bad" / "SPEC.yaml"
            ignored_spec.parent.mkdir(parents=True, exist_ok=True)
            ignored_spec.write_text('track: "35b-mainline" # comment\n', encoding="utf-8")

            valid_spec = root / "experiments" / "good" / "SPEC.yaml"
            valid_spec.parent.mkdir(parents=True, exist_ok=True)
            valid_spec.write_text("track: 2b-mini-vla\n", encoding="utf-8")

            out = self._run_status(
                root,
                (
                    "## [OPEN] Topic `[id: t1]` `[opened: 2026-12-14]` `[iwe: Work/Demo]`\n"
                    "- [OPEN] Ignored spec `[id: b1]` `[spec: runs/bad/SPEC.yaml]`\n"
                    "- [OPEN] Missing spec `[id: b2]` `[spec: experiments/missing/SPEC.yaml]`\n"
                    "- [OPEN] Conflicting track `[id: b3]` `[spec: experiments/good/SPEC.yaml]` `[track: 35b-mainline]`\n"
                    "- [OPEN] Dup key `[id: b4]` `[track: a]` `[track: b]`\n"
                ),
            )
            self.assertIn("is gitignored", out)
            self.assertIn("Missing `[spec: experiments/missing/SPEC.yaml]`", out)
            self.assertIn("Conflicting `[track: 35b-mainline]` vs SPEC.yaml track `2b-mini-vla`", out)
            self.assertIn("duplicate conflicting `[track: ...]`", out)

    def test_escaping_spec_does_not_blind_gitignore_and_catches_symlinks_and_comment_tracks(self) -> None:
        with tempfile.TemporaryDirectory() as outer_td:
            outer = Path(outer_td)
            outside = outer / "outside.yaml"
            outside.write_text("track: outside\n", encoding="utf-8")

            root = outer / "repo"
            root.mkdir()
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            (root / ".gitignore").write_text("/runs/\nTODO_TREE.md\n", encoding="utf-8")

            ignored_spec = root / "runs" / "bad" / "SPEC.yaml"
            ignored_spec.parent.mkdir(parents=True, exist_ok=True)
            ignored_spec.write_text("track: 35b-mainline\n", encoding="utf-8")

            exp_dir = root / "experiments"
            exp_dir.mkdir(parents=True, exist_ok=True)
            (exp_dir / "link-ignored.yaml").symlink_to(ignored_spec)
            (exp_dir / "link-outside.yaml").symlink_to(outside)
            (exp_dir / "comment-track.yaml").write_text(
                "id: c1\ntrack: # placeholder\nnested:\n  track: nested-should-not-match\n",
                encoding="utf-8",
            )
            (exp_dir / "null-track.yaml").write_text("id: c2\ntrack: null\n", encoding="utf-8")

            out = self._run_status(
                root,
                (
                    "## [OPEN] Topic `[id: t1]` `[opened: 2026-12-14]` `[iwe: Work/Demo]`\n"
                    "- [OPEN] Escaping `[id: e1]` `[spec: ../outside.yaml]`\n"
                    "- [OPEN] Ignored `[id: e2]` `[spec: runs/bad/SPEC.yaml]`\n"
                    "- [OPEN] Symlink to ignored `[id: e3]` `[spec: experiments/link-ignored.yaml]`\n"
                    "- [OPEN] Symlink escape `[id: e4]` `[spec: experiments/link-outside.yaml]`\n"
                    "- [OPEN] Comment track `[id: e5]` `[spec: experiments/comment-track.yaml]`\n"
                    "- [OPEN] Null track `[id: e6]` `[spec: experiments/null-track.yaml]`\n"
                ),
            )
            self.assertIn("`[spec: ../outside.yaml]` escapes repository root", out)
            self.assertIn("`[spec: runs/bad/SPEC.yaml]` is gitignored", out)
            self.assertIn("`[spec: experiments/link-ignored.yaml]` is gitignored", out)
            self.assertIn("`[spec: experiments/link-outside.yaml]` escapes repository root", out)
            self.assertIn("`[spec: experiments/comment-track.yaml]` missing top-level `track:` field", out)
            self.assertIn("`[spec: experiments/null-track.yaml]` missing top-level `track:` field", out)


if __name__ == "__main__":
    unittest.main()
