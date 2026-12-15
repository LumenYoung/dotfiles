#!/usr/bin/env python3
"""Parse, validate, remind, and dependency-aware archive TODO_TREE.md.

Standard library only. Designed for ~/.pi/agent/skills/global/open-branch-tracker/.

Syntax conventions in TODO_TREE.md:
  - Top-level topics:  ## [STATUS] Title `[id: foo]` `[opened: YYYY-MM-DD]` `[iwe: ...]` ...
  - Nested branches:   two-space indentation with `- [STATUS] Title ...`
  - Status tags:       [OPEN] | [RUNNING] | [WAITING] | [PAUSED] | [DONE]
  - Metadata tags:     `[key: value]` or [key: value]
      * id:         short unique slug (e.g. em-r2-rollout)
      * deps:       comma-separated upstream IDs (e.g. em-r2-rollout, em-sft20)
      * opened:     YYYY-MM-DD
      * dispatched: YYYY-MM-DD HH:MMZ
      * assignee:   agent or human name
      * eta:        freeform ETA string
      * iwe:        IWE page key or `none`
      * spec:       git-tracked per-experiment SPEC.yaml path (e.g. experiments/<id>/SPEC.yaml) or `none`
      * track:      optional track label (only when no [spec:] is set; SPEC.yaml owns `track:` as SSoT)
      * artifact:   terminal deliverable path(s) (e.g., review HTML, manifest, CPFS slug, or `none`); alias `artifacts`
  - Special bottom sections (excluded from active topic parsing):
      ## Paused
      ## Archive
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

VALID_STATUSES = {"OPEN", "RUNNING", "WAITING", "PAUSED", "DONE"}
ACTIVE_STATUSES = {"OPEN", "RUNNING", "WAITING", "PAUSED"}
SPECIAL_SECTIONS = {"paused", "archive"}

HEADING_RE = re.compile(r"^##\s+\[(OPEN|RUNNING|WAITING|PAUSED|DONE)\]\s+(.*)$")
SPECIAL_H2_RE = re.compile(r"^##\s+(.+?)\s*$")
ITEM_RE = re.compile(r"^(\s*)-\s+\[(OPEN|RUNNING|WAITING|PAUSED|DONE)\]\s+(.*)$")
META_RE = re.compile(r"`?\[([a-zA-Z0-9_-]+):\s*([^\]]+?)\]`?")


@dataclass
class Node:
    kind: str  # "topic" | "item"
    status: str
    raw_line: str
    line_no: int  # 0-based index into lines
    indent: int  # -1 for topic, >=0 for item
    title: str
    meta: dict[str, str] = field(default_factory=dict)
    dup_conflicts: list[str] = field(default_factory=list)
    extra_lines: list[int] = field(default_factory=list)  # continuation / non-status lines
    children: list["Node"] = field(default_factory=list)
    parent: "Node | None" = None

    @property
    def node_id(self) -> str | None:
        v = self.meta.get("id")
        return v.strip() if v else None

    @property
    def deps(self) -> list[str]:
        raw = self.meta.get("deps", "")
        return [x.strip() for x in raw.split(",") if x.strip()]

    def subtree_nodes(self) -> list["Node"]:
        out = [self]
        for c in self.children:
            out.extend(c.subtree_nodes())
        return out

    def subtree_line_indices(self) -> set[int]:
        idxs = {self.line_no, *self.extra_lines}
        for c in self.children:
            idxs |= c.subtree_line_indices()
        return idxs

    def all_done(self) -> bool:
        return all(n.status == "DONE" for n in self.subtree_nodes())


def parse_meta(text: str) -> tuple[str, dict[str, str], list[str]]:
    meta: dict[str, str] = {}
    dup_conflicts: list[str] = []
    for m in META_RE.finditer(text):
        key = m.group(1).strip().lower()
        val = m.group(2).strip()
        if key not in meta:
            meta[key] = val
        elif key in ("deps", "artifact", "artifacts"):
            meta[key] = meta[key] + ", " + val
        elif meta[key] != val:
            dup_conflicts.append(f"duplicate conflicting `[{key}: ...]` (`{meta[key]}` vs `{val}`)")
    # Clean title by stripping trailing metadata tags for display
    title = META_RE.sub("", text)
    title = re.sub(r"\s+", " ", title).strip(" -—`")
    return title, meta, dup_conflicts


SPEC_TRACK_RE = re.compile(r"^(?:track|inherits_track)\s*:\s*(.+?)\s*$", re.MULTILINE)


def parse_spec_track(spec_text: str) -> str | None:
    m = SPEC_TRACK_RE.search(spec_text)
    if not m:
        return None
    val = m.group(1).strip()
    if not val or val.startswith("#"):
        return None
    dq = re.match(r'^"([^"]*)"(?:\s+#.*)?$', val)
    if dq:
        return dq.group(1).strip() or None
    sq = re.match(r"^'([^']*)'(?:\s+#.*)?$", val)
    if sq:
        return sq.group(1).strip() or None
    val = re.split(r"\s+#", val, maxsplit=1)[0].strip()
    if not val or val.lower() in ("null", "~"):
        return None
    return val


def check_git_ignored(repo_root: Path, rel_paths: list[str]) -> set[str]:
    """Return subset of validated in-repo rel_paths that git reports as ignored (best-effort)."""
    if not rel_paths:
        return set()
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_root), "check-ignore", "--stdin", "-z"],
            input="\0".join(rel_paths) + "\0",
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if proc.returncode not in (0, 1):
            return set()
        return {entry for entry in proc.stdout.split("\0") if entry}
    except (OSError, subprocess.SubprocessError):
        return set()


def parse_tree(lines: list[str]) -> tuple[list[Node], dict[str, int]]:
    topics: list[Node] = []
    special_starts: dict[str, int] = {}
    current_topic: Node | None = None
    stack: list[Node] = []
    in_special = False

    for idx, line in enumerate(lines):
        hm = HEADING_RE.match(line)
        if hm:
            in_special = False
            status, rest = hm.group(1), hm.group(2)
            title, meta, dup_conflicts = parse_meta(rest)
            node = Node(
                kind="topic",
                status=status,
                raw_line=line,
                line_no=idx,
                indent=-1,
                title=title,
                meta=meta,
                dup_conflicts=dup_conflicts,
            )
            topics.append(node)
            current_topic = node
            stack = [node]
            continue

        sm = SPECIAL_H2_RE.match(line)
        if sm:
            sec_name = sm.group(1).strip().lower()
            if sec_name in SPECIAL_SECTIONS:
                special_starts[sec_name] = idx
                in_special = True
                current_topic = None
                stack = []
            continue

        if in_special or current_topic is None:
            continue

        im = ITEM_RE.match(line)
        if im:
            indent = len(im.group(1))
            status, rest = im.group(2), im.group(3)
            title, meta, dup_conflicts = parse_meta(rest)
            while len(stack) > 1 and stack[-1].indent >= indent:
                stack.pop()
            parent = stack[-1]
            node = Node(
                kind="item",
                status=status,
                raw_line=line,
                line_no=idx,
                indent=indent,
                title=title,
                meta=meta,
                dup_conflicts=dup_conflicts,
                parent=parent,
            )
            parent.children.append(node)
            stack.append(node)
        elif line.strip():
            # Attach non-empty continuation line (e.g. plain sub-bullet without status) to last node
            if stack:
                stack[-1].extra_lines.append(idx)

    return topics, special_starts


def collect_active_dep_refs(topics: list[Node]) -> tuple[dict[str, Node], dict[str, list[Node]]]:
    """Return (id -> node map, target_id -> list of active nodes depending on it)."""
    id_map: dict[str, Node] = {}
    all_nodes: list[Node] = []
    for t in topics:
        all_nodes.extend(t.subtree_nodes())
    for n in all_nodes:
        if n.node_id:
            id_map[n.node_id] = n

    active_refs: dict[str, list[Node]] = {}
    for n in all_nodes:
        if n.status in ACTIVE_STATUSES:
            for dep in n.deps:
                active_refs.setdefault(dep, []).append(n)
    return id_map, active_refs


def find_collapsible(
    topics: list[Node],
    active_refs: dict[str, list[Node]],
) -> tuple[list[Node], list[tuple[Node, list[str]]]]:
    """Find highest-level fully-[DONE] roots/branches with zero active external dependents.

    Returns (eligible_nodes, blocked_done_nodes_with_reasons).
    """
    eligible: list[Node] = []
    blocked: list[tuple[Node, list[str]]] = []

    def visit(node: Node) -> None:
        if node.all_done():
            sub_ids = {x.node_id for x in node.subtree_nodes() if x.node_id}
            sub_set = set(id(x) for x in node.subtree_nodes())
            blocking_reasons: list[str] = []
            for sid in sorted(sub_ids):
                ext_deps = [r for r in active_refs.get(sid, []) if id(r) not in sub_set]
                if ext_deps:
                    names = ", ".join(r.node_id or r.title[:30] for r in ext_deps)
                    blocking_reasons.append(f"id `{sid}` referenced by active: {names}")
            if not blocking_reasons:
                eligible.append(node)
            else:
                blocked.append((node, blocking_reasons))
            return
        for child in node.children:
            visit(child)

    for topic in topics:
        visit(topic)
    return eligible, blocked


def parse_utc(ts: str) -> datetime | None:
    for fmt in ("%Y-%m-%d %H:%MZ", "%Y-%m-%dT%H:%MZ", "%Y-%m-%d %H:%M:%SZ"):
        try:
            return datetime.strptime(ts.strip(), fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def cmd_status(tree_path: Path, archive_path: Path, stale_mins: int) -> int:
    lines = tree_path.read_text(encoding="utf-8").splitlines()
    topics, _ = parse_tree(lines)
    id_map, active_refs = collect_active_dep_refs(topics)

    # Also collect archived IDs so deps pointing to already-archived items aren't flagged as broken
    archived_ids: set[str] = set()
    if archive_path.exists():
        for line in archive_path.read_text(encoding="utf-8").splitlines():
            _, m, _ = parse_meta(line)
            if "id" in m:
                archived_ids.add(m["id"].strip())

    now = datetime.now(timezone.utc)
    waiting: list[Node] = []
    open_unstarted: list[Node] = []
    running: list[Node] = []
    stale: list[tuple[Node, int]] = []
    warnings: list[str] = []

    repo_root = tree_path.resolve().parent
    spec_refs_to_check: list[tuple[Node, str]] = []
    seen_ids: dict[str, int] = {}
    for t in topics:
        if "iwe" not in t.meta:
            warnings.append(f"L{t.line_no+1}: Topic missing `[iwe: ...]` — {t.title[:50]}")
        for n in t.subtree_nodes():
            for conflict in n.dup_conflicts:
                warnings.append(f"L{n.line_no+1}: {conflict} in `{n.node_id or n.title[:35]}`")
            spec_val = n.meta.get("spec")
            if spec_val and spec_val.lower() != "none":
                spec_refs_to_check.append((n, spec_val))
            if n.node_id:
                if n.node_id in seen_ids:
                    warnings.append(f"L{n.line_no+1}: Duplicate id `{n.node_id}` (first at L{seen_ids[n.node_id]+1})")
                seen_ids[n.node_id] = n.line_no
            for dep in n.deps:
                if dep not in id_map and dep not in archived_ids:
                    warnings.append(f"L{n.line_no+1}: Unknown dep `{dep}` in `{n.node_id or n.title[:30]}`")
            if n.kind == "topic":
                continue
            if n.status == "DONE":
                if "artifact" not in n.meta and "artifacts" not in n.meta:
                    warnings.append(
                        f"L{n.line_no+1}: [DONE] missing `[artifact: ...]` — {n.node_id or n.title[:45]}"
                    )
            elif n.status == "WAITING":
                waiting.append(n)
            elif n.status == "OPEN":
                open_unstarted.append(n)
            elif n.status == "RUNNING":
                running.append(n)
                disp = n.meta.get("dispatched")
                if disp:
                    dt = parse_utc(disp)
                    if dt:
                        age = int((now - dt).total_seconds() // 60)
                        if age >= stale_mins:
                            stale.append((n, age))
                else:
                    warnings.append(f"L{n.line_no+1}: [RUNNING] missing `[dispatched: ...]` — {n.title[:40]}")

    # Validate [spec: ...] pointers: inside repo, exists, git-tracked (not ignored), and track consistency
    valid_specs: list[tuple[Node, str, Path, str, str]] = []
    for n, spec_rel in spec_refs_to_check:
        if Path(spec_rel).is_absolute():
            warnings.append(f"L{n.line_no+1}: `[spec: {spec_rel}]` must be a repo-relative tracked path")
            continue
        lexical_path = Path(repo_root / spec_rel)
        try:
            # Check symlink-resolved path stays inside repo_root
            candidate = lexical_path.resolve()
            canonical_rel = candidate.relative_to(repo_root).as_posix()
        except (ValueError, OSError):
            warnings.append(f"L{n.line_no+1}: `[spec: {spec_rel}]` escapes repository root")
            continue
        # Also verify the un-resolved lexical path does not traverse outside repo_root
        try:
            lexical_in_repo = Path(
                *(p for p in Path(spec_rel).parts if p not in ("", "."))
            )
            if ".." in lexical_in_repo.parts:
                # Re-check normalized lexical path without following symlinks
                norm_parts: list[str] = []
                for part in Path(spec_rel).parts:
                    if part in ("", "."):
                        continue
                    if part == "..":
                        if not norm_parts:
                            raise ValueError("escapes")
                        norm_parts.pop()
                    else:
                        norm_parts.append(part)
                lexical_rel = "/".join(norm_parts)
            else:
                lexical_rel = lexical_in_repo.as_posix()
        except ValueError:
            warnings.append(f"L{n.line_no+1}: `[spec: {spec_rel}]` escapes repository root")
            continue
        if not candidate.is_file():
            warnings.append(f"L{n.line_no+1}: Missing `[spec: {spec_rel}]` — {n.node_id or n.title[:40]}")
            continue
        valid_specs.append((n, spec_rel, candidate, lexical_rel, canonical_rel))

    git_query_paths = sorted(
        {p for _, _, _, lex, can in valid_specs for p in (lex, can) if p}
    )
    ignored_specs = check_git_ignored(repo_root, git_query_paths)
    spec_track_cache: dict[str, str | None] = {}
    for n, spec_rel, candidate, lexical_rel, canonical_rel in valid_specs:
        if lexical_rel in ignored_specs or canonical_rel in ignored_specs:
            warnings.append(
                f"L{n.line_no+1}: `[spec: {spec_rel}]` is gitignored — move run specs to a git-tracked path (e.g. experiments/<id>/SPEC.yaml)"
            )
        if canonical_rel not in spec_track_cache:
            try:
                spec_track_cache[canonical_rel] = parse_spec_track(candidate.read_text(encoding="utf-8"))
            except (OSError, UnicodeError):
                spec_track_cache[canonical_rel] = None
        spec_track = spec_track_cache[canonical_rel]
        if not spec_track:
            warnings.append(f"L{n.line_no+1}: `[spec: {spec_rel}]` missing top-level `track:` field")
        elif "track" in n.meta and n.meta["track"].strip() != spec_track:
            warnings.append(
                f"L{n.line_no+1}: Conflicting `[track: {n.meta['track']}]` vs SPEC.yaml track `{spec_track}` (`{spec_rel}`) — SPEC.yaml is SSoT"
            )

    print(f"=== TODO_TREE Status ({now.strftime('%Y-%m-%d %H:%MZ')}) ===")
    print(f"Topics: {len(topics)} | RUNNING: {len(running)} | WAITING: {len(waiting)} | OPEN: {len(open_unstarted)}")

    if waiting:
        print("\n[WAITING — needs decision / upstream]:")
        for n in waiting:
            who = n.meta.get("assignee", "?")
            nid = f"({n.node_id}) " if n.node_id else ""
            print(f"  - {nid}[assignee: {who}] {n.title[:110]}")

    if stale:
        print(f"\n[OVERDUE / LONG-RUNNING >= {stale_mins}m since dispatched — check agent/disk]:")
        for n, age in sorted(stale, key=lambda x: -x[1]):
            who = n.meta.get("assignee", "?")
            eta = n.meta.get("eta", "?")
            nid = f"({n.node_id}) " if n.node_id else ""
            print(f"  - {nid}{age}m elapsed [assignee: {who}] [eta: {eta}] {n.title[:90]}")

    if open_unstarted:
        print("\n[OPEN — unstarted next steps]:")
        for n in open_unstarted:
            deps = f" [deps: {n.meta['deps']}]" if "deps" in n.meta else ""
            nid = f"({n.node_id}) " if n.node_id else ""
            print(f"  - {nid}{n.title[:100]}{deps}")

    eligible, blocked = find_collapsible(topics, active_refs)
    if eligible:
        print(f"\n[COLLAPSIBLE -> ARCHIVE READY ({len(eligible)})]:")
        for n in eligible:
            print(f"  - L{n.line_no+1} ({n.kind}) `{n.node_id or '-'}` {n.title[:90]}")
    if blocked:
        print(f"\n[DONE BUT KEPT — active dependents exist ({len(blocked)})]:")
        for n, reasons in blocked:
            print(f"  - L{n.line_no+1} ({n.kind}) `{n.node_id or '-'}` {n.title[:70]} -> {'; '.join(reasons)}")

    if warnings:
        print(f"\n[WARNINGS ({len(warnings)})]:")
        for w in warnings:
            print(f"  ! {w}")
    return 0


def cmd_archive(tree_path: Path, archive_path: Path, apply: bool) -> int:
    lines = tree_path.read_text(encoding="utf-8").splitlines()
    topics, _ = parse_tree(lines)
    _, active_refs = collect_active_dep_refs(topics)
    eligible, blocked = find_collapsible(topics, active_refs)

    if not eligible:
        print("No fully-[DONE] root topics or independent branches eligible to collapse/archive.")
        if blocked:
            print("Kept [DONE] branches still referenced by active [deps:]:")
            for n, reasons in blocked:
                print(f"  - L{n.line_no+1} `{n.node_id or '-'}` {n.title[:70]} ({'; '.join(reasons)})")
        return 0

    remove_indices: set[int] = set()
    archived_blocks: list[str] = []
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    for n in eligible:
        sub_idxs = sorted(n.subtree_line_indices())
        remove_indices |= set(sub_idxs)
        # Also eat one trailing blank line after a collapsed topic
        if n.kind == "topic" and sub_idxs[-1] + 1 < len(lines) and not lines[sub_idxs[-1] + 1].strip():
            remove_indices.add(sub_idxs[-1] + 1)

        block_lines = [lines[i] for i in sub_idxs]
        # Annotate root archived line with [archived: YYYY-MM-DD] if not already tagged
        if "[archived:" not in block_lines[0]:
            block_lines[0] = f"{block_lines[0]} `[archived: {today}]`"
        # Convert topic heading to bullet under ## Archived YYYY-MM-DD for uniform archive log
        if block_lines[0].startswith("## "):
            block_lines[0] = "- " + block_lines[0][3:]
            block_lines[1:] = ["  " + l for l in block_lines[1:]]
        else:
            # Normalize leading indentation to 0
            min_ind = len(block_lines[0]) - len(block_lines[0].lstrip(" "))
            block_lines = [l[min_ind:] if len(l) >= min_ind else l for l in block_lines]
        archived_blocks.append("\n".join(block_lines))

    print(f"Eligible to collapse/archive ({len(eligible)} subtree(s), {len(remove_indices)} line(s)):")
    for n in eligible:
        print(f"  - L{n.line_no+1} ({n.kind}) `{n.node_id or '-'}` {n.title[:95]}")
    if blocked:
        print("Skipped (still referenced by active [deps:]):")
        for n, reasons in blocked:
            print(f"  - L{n.line_no+1} `{n.node_id or '-'}` ({'; '.join(reasons)})")

    if not apply:
        print("\nDry run only. Re-run with `--apply` to update TODO_TREE.md and TODO_TREE_ARCHIVE.md.")
        return 0

    # 1. Rewrite TODO_TREE.md without removed indices (collapsing accidental double blank lines)
    new_tree_lines = [l for i, l in enumerate(lines) if i not in remove_indices]
    cleaned: list[str] = []
    for l in new_tree_lines:
        if not l.strip() and cleaned and not cleaned[-1].strip():
            continue
        cleaned.append(l)
    tree_path.write_text("\n".join(cleaned).rstrip() + "\n", encoding="utf-8")

    # 2. Prepend archived blocks under `## Archived YYYY-MM-DD` in TODO_TREE_ARCHIVE.md
    if archive_path.exists():
        arch_text = archive_path.read_text(encoding="utf-8")
    else:
        arch_text = "# Open-Branch Todo Tree Archive\n> Rotated completed subtrees from `TODO_TREE.md` (newest first).\n"

    sec_header = f"## Archived {today}"
    joined_blocks = "\n".join(archived_blocks)
    if sec_header in arch_text:
        arch_text = arch_text.replace(sec_header + "\n", f"{sec_header}\n{joined_blocks}\n", 1)
    else:
        # Insert right before first existing `## Archived` or at end
        m = re.search(r"^## Archived ", arch_text, re.MULTILINE)
        insertion = f"{sec_header}\n{joined_blocks}\n\n"
        if m:
            arch_text = arch_text[: m.start()] + insertion + arch_text[m.start() :]
        else:
            arch_text = arch_text.rstrip() + "\n\n" + insertion
    archive_path.write_text(arch_text.rstrip() + "\n", encoding="utf-8")
    print(f"\nApplied: collapsed {len(eligible)} subtree(s) into {archive_path}.")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description="Manage TODO_TREE.md status, reminders, and dependency-aware archiving.")
    p.add_argument("--tree", type=Path, default=Path("TODO_TREE.md"), help="Path to TODO_TREE.md")
    p.add_argument("--archive", type=Path, default=Path("TODO_TREE_ARCHIVE.md"), help="Path to TODO_TREE_ARCHIVE.md")
    sub = p.add_subparsers(dest="cmd", required=True)

    s_st = sub.add_parser("status", help="Show open/waiting/overdue branches, warnings, and archive candidates")
    s_st.add_argument("--stale-mins", type=int, default=60, help="Flag [RUNNING] items older than N minutes")

    s_ar = sub.add_parser("archive", help="Collapse eligible fully-[DONE] dependency-free subtrees into archive")
    s_ar.add_argument("--apply", action="store_true", help="Write changes (default is dry-run)")

    args = p.parse_args()
    if not args.tree.exists():
        print(f"Error: {args.tree} not found", file=sys.stderr)
        return 2
    if args.cmd == "status":
        return cmd_status(args.tree, args.archive, args.stale_mins)
    if args.cmd == "archive":
        return cmd_archive(args.tree, args.archive, args.apply)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
