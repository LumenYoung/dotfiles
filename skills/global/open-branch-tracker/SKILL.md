---
name: open-branch-tracker
description: Maintain a repo-local, human-readable Markdown Todo Tree (TODO_TREE.md) with newest-first ordering, inline metadata, mandatory IWE doc writeback before completion, archive rotation (TODO_TREE_ARCHIVE.md), and end-of-turn open-branch reminders.
---

# Open-Branch Todo Tree (`TODO_TREE.md`)

Part of `Work/AgentTeamWorkflow` (canonical spec: `Work/EnduringContextPreserving`): owns **Track A · Working Memory** (`TODO_TREE.md` / `TODO_TREE_ARCHIVE.md`), paired with `enduring-context-curator` (**Track B · Semantic Memory**) and `Work/AntiDriftMechanism` (Pillar 3). Keeps parallel tracks and follow-ups from dropping across ACP compressions, restarts, or long waits.

## Files & Ordering

- **Active tree:** `<repo>/TODO_TREE.md` (lean, human-editable). **Archive:** `<repo>/TODO_TREE_ARCHIVE.md` (rotated completed subtrees). Add both to `.gitignore` when operational state stays local (never force-commit local tracking files).
- **Hierarchy & newest-first:** organize by topic (`##`) with 2-space indented child branches (`-`). Prepend **newest top-level topics** at the top of the active section and **newest child branches** at the top of their parent's list. Keep `## Paused` and `## Archive` at the bottom.

## Status Tags (Strict 5-State Vocabulary)

Every topic (`##`) and branch (`-`) starts with one exact tag:

| Tag | Meaning & Transition Rule |
|---|---|
| `[OPEN]` | Active branch ready for next step or not yet dispatched. Default for newly proposed/approved work; must stay visible in reminders. |
| `[RUNNING]` | Actively executing via a named agent, pod, or background job. Move to `[DONE]` only after passing completion gates below; move to `[WAITING]` if blocked. |
| `[WAITING]` | Blocked on an explicit human decision, approval, or upstream dependency (state blocker inline). Surface in reminders until resolved. |
| `[PAUSED]` | Set **only** when the human explicitly defers/deprioritizes the branch (record date + reason); move under `## Paused`. |
| `[DONE]` | Set **only** after verified artifacts (`[artifact: ...]`) AND IWE writeback (`[iwe: ...]`) pass (or explicit human close/cancel). |

**Hard rule:** never mark an `[OPEN]` or `[WAITING]` branch as `[PAUSED]` or `[DONE]` merely because it went quiet or aged out of context.

## Inline Metadata & Stall Checks

Attach concise bracketed tags directly to topics and actionable items:
- `[id: <short-slug>]` / `[deps: <id1>, <id2>]` — cross-branch dependency tracking.
- `[opened: YYYY-MM-DD]` — creation date; `[dispatched: YYYY-MM-DD HH:MMZ]` — required UTC launch time on `[RUNNING]` items; optional `[eta: ...]`.
- `[assignee: <agent-or-human>]` — current owner (e.g., `jevision-1`, `human`).
- `[iwe: <exact-page-key-or-none>]` — associated IWE page(s).
- `[spec: <repo-relative-path>]` — optional pointer to a **git-tracked** per-experiment run spec (e.g., `experiments/<id>/SPEC.yaml`; never under gitignored `/runs/`). `SPEC.yaml` owns `track:` as SSoT; avoid repeating `[track: ...]` on the line (if repeated, `todo_tree.py status` flags any conflict).
- `[artifact: <path1>, <path2>]` (alias `[artifacts: ...]`) — concrete deliverable path(s), review HTML, summary report, `manifest.sha256`, or CPFS slug (`[artifact: none]` strictly for pure decision/housekeeping items).

**Proactive stall check:** run `python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py status --stale-mins 60`. If a `[RUNNING]` item is overdue, ping `[assignee: ...]` or inspect pod/disk logs instead of waiting passively.

## Mandatory Completion Gates (IWE Writeback + Terminal Artifact)

Before marking any non-trivial branch `[DONE]`:
1. **IWE writeback:** declare `[iwe: <exact-page-key>]` on every topic/non-trivial branch (use `[iwe: none]` only for local housekeeping or the fallback below). Write verified outcomes, metrics, artifacts/SHAs, and decisions back via `iwe-page-editor` and review the updated page.
2. **Terminal artifact link:** attach `[artifact: ...]` pointing first to the primary inspectable deliverable (review HTML, comparison table/summary Markdown, verified `manifest.sha256`, frozen CPFS slug, or commit/PR).
3. **Standalone-file fallback:** when no IWE page fits (or a new page would fragment the KB), save a clean standalone Markdown report in the repo, link `[artifact: <path>]` and `[iwe: none]`, and **explicitly tell the user** it was not written to IWE with the reason and file path. Never silently skip writeback.
4. If execution finished on disk but either gate is unverified, keep the branch `[OPEN]` (or add `- [OPEN] Write verified results back to [iwe: ...]`).

## Dependency-Aware Archive Collapse (`TODO_TREE_ARCHIVE.md`)

Collapse a topic or nested branch **only when BOTH hold**:
1. The node and every descendant are `[DONE]` (with verified IWE writeback); **AND**
2. Zero active (`[OPEN]`/`[RUNNING]`/`[WAITING]`/`[PAUSED]`) nodes anywhere in `TODO_TREE.md` reference any `[id: ...]` inside that subtree via `[deps: ...]`.

```bash
# Inspect open/waiting/overdue branches, dependency warnings, and archive candidates
python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py status --stale-mins 60
# Preview eligible collapses (dry-run), then apply to TODO_TREE_ARCHIVE.md
python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py archive
python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py archive --apply
```

## Tree Template

```markdown
# <Project> Open-Branch Todo Tree
> Last updated: YYYY-MM-DD HH:MM UTC | Archive: `TODO_TREE_ARCHIVE.md`

## [OPEN] <Newest Topic> `[opened: YYYY-MM-DD]` `[iwe: Project/Subpage]`
- [RUNNING] <Newest step> `[dispatched: YYYY-MM-DD HH:MMZ]` `[assignee: worker-1]` `[eta: ~40m]`
  - [OPEN] <Next step + write back to IWE> `[iwe: Project/Subpage]`
- [WAITING] <Blocked step> `[opened: YYYY-MM-DD]` `[assignee: human]` — **needs decision:** <question>

## Paused
- [PAUSED] <Branch> `[opened: YYYY-MM-DD]` `[paused: YYYY-MM-DD]` `[iwe: ...]` — user requested: <reason>

## Archive
- Completed subtrees rotate to `TODO_TREE_ARCHIVE.md`.
```

## Lifecycle Triggers

1. **Session start / post-compaction or ACP `compress`:** read `TODO_TREE.md` alongside IWE `anchor` pages and `CONTRACT.yaml` (if present).
2. **Immediate writeback:** update `TODO_TREE.md` on every branch open, dispatch, stall, verified completion, or explicit pause/close.
3. **End-of-turn Open-Branch Reminder:** on substantive milestones, decision check-ins, or phase wrap-ups (skip trivial acks), append a compact **`Open Branches`** footer (3–6 bullets max) surfacing `[WAITING]` decisions, unstarted `[OPEN]` items, overdue `[RUNNING]` items, and the count of active `[RUNNING]` tracks.
