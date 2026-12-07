---
name: open-branch-tracker
description: Maintain a repo-local, human-readable Markdown Todo Tree (TODO_TREE.md) with newest-first ordering, inline metadata, mandatory IWE doc writeback before completion, archive rotation (TODO_TREE_ARCHIVE.md), and end-of-turn open-branch reminders.
---

# Open-Branch Todo Tree (`TODO_TREE.md`)

Part of the **Enduring Context** dual-track series (`Work/EnduringContextPreserving`): this skill owns **Track A · Working Memory** (`TODO_TREE.md` / `TODO_TREE_ARCHIVE.md`), paired with **`enduring-context-curator`** (**Track B · Semantic Memory** for periodic IWE project-tree curation, tiering, and restructuring).

Use this workflow in long-running or multi-track repositories so parallel ideas, experiments, and follow-up threads never silently drop across ACP compressions, session restarts, or long waits.

## Files & Git Hygiene

- **Active tree:** `<repo>/TODO_TREE.md` — stays lean, human-editable, and scannable.
- **Archive file:** `<repo>/TODO_TREE_ARCHIVE.md` — holds rotated completed/cancelled subtrees so `TODO_TREE.md` never grows unbounded on long projects.
- Add both `TODO_TREE.md` and `TODO_TREE_ARCHIVE.md` to `.gitignore` when the repository keeps operational task state local (confirm repo policy; never force-commit local tracking files).

## Ordering & Hierarchy (Prepend Newest-First)

- Organize hierarchically by **topic** (`##`) with two-space indented child branches (`-`).
- **Prepend newest-first within every level while respecting hierarchy:**
  - Insert **new top-level topics** at the **top** of the active topics section (newest topic first).
  - Insert **new child branches/steps** at the **top** of their parent's children list (newest branch first), keeping dependent sub-steps nested directly underneath their parent.
  - Keep `## Paused` and `## Archive Pointer` at the bottom of `TODO_TREE.md`.

## Status Tags (Strict 5-State Vocabulary)

Every topic heading (`##`) and branch item (`-`) starts with one exact status tag:

| Tag | Meaning | Transition rule |
|---|---|---|
| `[OPEN]` | Active branch ready for its next step or not yet dispatched. **Must stay visible and be surfaced in reminders.** | Default state for newly proposed or approved work. |
| `[RUNNING]` | Actively executing via a named agent, pod, or background job. | Move to `[DONE]` only after **verified artifacts AND IWE writeback** (see constraint below); move to `[WAITING]` if blocked on a decision. |
| `[WAITING]` | Blocked on an explicit human decision, approval, or upstream dependency. State the exact decision/blocker inline. | Never silently drop; surface in reminders until resolved, paused, or cancelled. |
| `[PAUSED]` | **Only** set when the human explicitly says to pause, defer, or deprioritize this branch (record date + reason). | Excluded from active reminders; moved to `## Paused` so it can be resumed later. |
| `[DONE]` | **Only** set when verified artifacts exist (paths, SHAs, test results) and are linked via `[artifact: ...]` (e.g., review HTML, `manifest.sha256`, CPFS slug, or `[artifact: none]`), **AND** the associated IWE page writeback is completed (or explicitly `[iwe: none]`), OR the human explicitly closes/cancels it. | Periodically rotated out to `TODO_TREE_ARCHIVE.md` (see Archive Rotation). |

**Hard rule:** Never mark an `[OPEN]` or `[WAITING]` branch as `[PAUSED]` or `[DONE]` merely because it went quiet, aged out of context, or was compressed.

## Structured Inline Metadata & Dependency Links

Attach concise bracketed metadata tags directly to topics and actionable items:

- `[id: <short-slug>]` — stable short ID for cross-branch dependency tracking (e.g. `[id: em-r2-rollout]`).
- `[deps: <id1>, <id2>]` — upstream dependency IDs that this node depends on (e.g. `[deps: em-r2-rollout, em-sft20]`).
- `[opened: YYYY-MM-DD]` — date the topic/branch was created.
- `[dispatched: YYYY-MM-DD HH:MMZ]` — exact UTC timestamp when assigned/launched (required on `[RUNNING]` items).
- `[assignee: <agent-or-human>]` — current owner (e.g. `jevision-1`, `jevision-5`, `human`).
- `[iwe: <page-key-or-none>]` — associated IWE knowledge-base page(s) (see mandatory constraint below).
- `[artifact: <path1>, <path2>]` (alias `[artifacts: ...]`) — **required on `[DONE]` branches** (and recommended on `[RUNNING]`/`[OPEN]` once known). Link the concrete terminal deliverable(s) — e.g., standalone review HTML (`runs/.../review/index.html`), verified `manifest.sha256`, frozen dataset/CPFS slug, or code/report path — so any finished or archived task can be traced directly back to its inspectable output without searching logs. Use `[artifact: none]` strictly for pure decision/housekeeping items with no durable file output.
- Optional: `[eta: ...]`.

**Proactive stall check:** Run `python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py status --stale-mins 60` (or inspect `[dispatched: ...]` timestamps directly). If a `[RUNNING]` item has gone well past its expected window without an update, proactively ping/check the `[assignee: ...]` or inspect disk/pod logs instead of waiting passively.

## Specialized Constraint: Mandatory IWE Writeback & Terminal Artifact Traceability

When completing any non-trivial branch:

1. **IWE page association (when the workspace uses an IWE knowledge base):** Every topic (and any non-trivial branch) MUST declare `[iwe: <exact-page-key>]` (or `[iwe: none]` strictly for local-only housekeeping such as `.gitignore` / skill edits, or when using the explicit standalone-artifact fallback below). Before changing a branch to `[DONE]`, write its verified outcomes, metrics, artifacts/SHAs, and decisions back to the associated IWE page(s) (following the repo's IWE editor workflow, e.g., delegating to `iwe-page-editor` and reviewing the changed page).
2. **Terminal artifact link (`[artifact: ...]` / `[artifacts: ...]`):** Every `[DONE]` item MUST carry an explicit `[artifact: ...]` tag pointing to its concrete deliverable(s) — such as a standalone review HTML page, **a structured comparison table + conclusion markdown report** (e.g., `runs/.../summary.md` or `docs/notes/...md`), verified `manifest.sha256`, frozen dataset/CPFS slug, or PR/commit path (or `[artifact: none]` only when no file artifact exists). When a task's output is an HTML viewer or summary/table report, list that inspectable file first so future readers can open and trace the exact result immediately from `TODO_TREE.md` or `TODO_TREE_ARCHIVE.md`.
3. **Explicit standalone-file fallback when no IWE page fits:** If the user asks to record a decision, table, or finding ("记录某个 xxx") and no existing IWE page is an appropriate home (or creating a new IWE page would fragment the KB), save a clean standalone markdown artifact file in the repo (e.g. `runs/.../summary.md` or `docs/decisions/...md`), link it via `[artifact: <path>]` and `[iwe: none]` in `TODO_TREE.md`, **and explicitly report to the user** that it was NOT written to IWE along with the exact reason (e.g., no suitable IWE page) and the saved file path. Never silently skip IWE writeback.
4. If the code/experiment finished on disk but either the terminal artifact link or the IWE writeback (or explicit fallback disclosure) is not yet verified, keep the branch `[OPEN]` (or add a child `- [OPEN] Write verified results back to [iwe: ...]` under it) until all gates pass.

## Dependency-Aware Subtree Collapse & Archive (`TODO_TREE_ARCHIVE.md`)

Do **NOT** rotate items purely by count. Collapse a root topic or nested branch into `TODO_TREE_ARCHIVE.md` **if and only if BOTH conditions hold**:

1. **Subtree complete:** the node AND every descendant under it are `[DONE]` (including verified IWE writeback); **AND**
2. **No active dependents:** zero active (`[OPEN]` / `[RUNNING]` / `[WAITING]` / `[PAUSED]`) nodes anywhere in `TODO_TREE.md` reference any `[id: ...]` inside that subtree via `[deps: ...]`.

If a `[DONE]` branch is still referenced by an active node's `[deps: ...]`, **keep it visible** in `TODO_TREE.md` until all downstream active dependents finish or drop that dependency.

### Semi-Automated Helper Script (`scripts/todo_tree.py`)

Use the zero-dependency parser bundled with this skill:

```bash
# 1. Inspect open/waiting/overdue branches, dependency warnings, and archive candidates
python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py status --stale-mins 60

# 2. Preview which completed subtrees are safe to collapse (dry-run by default)
python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py archive

# 3. Apply collapse: moves eligible subtrees out of TODO_TREE.md and prepends them under ## Archived YYYY-MM-DD in TODO_TREE_ARCHIVE.md
python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py archive --apply
```

## Tree Template

```markdown
# <Project> Open-Branch Todo Tree
> Last updated: YYYY-MM-DD HH:MM UTC
> Archive: `TODO_TREE_ARCHIVE.md`

## [OPEN] <Newest Topic> `[opened: YYYY-MM-DD]` `[iwe: Project/Subpage]`
- [RUNNING] <Newest step> `[dispatched: YYYY-MM-DD HH:MMZ]` `[assignee: worker-1]` `[eta: ~40m]`
  - [OPEN] <Next step once running finishes + write back to IWE> `[iwe: Project/Subpage]`
- [WAITING] <Blocked step> `[opened: YYYY-MM-DD]` `[assignee: human]` — **needs decision:** <question>

## [OPEN] <Older Topic> `[opened: YYYY-MM-DD]` `[iwe: Project/OtherPage]`
...

## Paused
- [PAUSED] <Branch> `[opened: YYYY-MM-DD]` `[paused: YYYY-MM-DD]` `[iwe: ...]` — user requested: <reason>

## Archive
- Older completed topics and milestones are rotated to `TODO_TREE_ARCHIVE.md`.
```

## Lifecycle Triggers

1. **Session start / after every ACP `compress`:** Read `TODO_TREE.md` first (before/alongside canonical IWE anchor pages) so zero open branches are lost.
2. **Immediate writeback:** Update `TODO_TREE.md` whenever a branch opens, gets dispatched, stalls, completes (post-IWE writeback), or is explicitly paused/closed by the user.
3. **End-of-turn Open-Branch Reminder:** On substantive milestone reports, decision check-ins, or phase wrap-ups (skip on trivial 1-line acks), append a compact **`Open Branches`** footer (3–6 bullets max) surfacing `[WAITING]` decisions, unstarted `[OPEN]` branches, any overdue `[RUNNING]` items, and a 1-line count of active `[RUNNING]` tracks.
