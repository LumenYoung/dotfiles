---
name: enduring-context-curator
description: Curate, audit, bootstrap, and periodically restructure a project's IWE knowledge tree under Work/EnduringContextPreserving (Track B Semantic Memory, paired with open-branch-tracker Track A Working Memory). Use when initializing enduring context for a repo, auditing outdated root or architecture pages, splitting bloated anchors into detail-log or Archive pages, or verifying scoped anchor discovery.
---

# Enduring Context Curator (IWE Project Tree — Track B)

Part of `Work/AgentTeamWorkflow` (canonical spec: `Work/EnduringContextPreserving`, paired with `open-branch-tracker` Track A Working Memory and `Work/AntiDriftMechanism` Pillar 3). Keeps a project's IWE tree readable, structured, and compact across long lifecycles, restarts, and compactions.

Modes: **Bootstrap** (create `.agents/enduring-context.json`, root Project Hub, initial `anchor` tags, `TODO_TREE.md`) and **Periodic Hygiene** (clean stale progress logs, overlapping hubs, or bloated tables).

## 1. Dual-Track Boundary & Role Tiers

- **Working vs. Semantic Memory:** live status/schedules/nudges stay in `TODO_TREE.md`; durable architecture, motivation, milestone conclusions, 4-element decisions, and curated navigation live in IWE.

| Tier Tag | Role | Authoring & Placement Rule |
|---|---|---|
| `anchor` | **Coherent Narrative Anchor** (loaded by supervisor on start/compaction) | Project's `anchor` pages collectively cover every key subsystem (complex subdomains may span multiple anchors). Each tells one self-contained story: **(1) why it exists, (2) what happened, (3) what was done/achieved, (4) how it connects**. Project root is the top-level Project Hub (`anchor`). |
| `detail-log` | **On-Demand Supporting Detail** (excluded from auto-reload) | Combine `detail-log` with one content-kind tag: `operation` (runbooks/SOPs linked with *"read when..."* triggers), `experiment` (round logs, ablations, SHA manifests, pod receipts), `implementation` (low-level code/tensor/pipeline mechanics), or `background` (surveys/trade-off deep dives). |
| `archive` | **Historical Reference** | Tag superseded pages **in place** to preserve links; place freshly extracted historical sections under `<Root>/Archive/<Page>`. |

- **4-Element Embedded Decisions:** record durable decisions inside the matching scoped `anchor` page with: **(1) Decision**, **(2) Scope**, **(3) Context & Rationale** (with `detail-log` links), and **(4) Revisit / Expiry Condition**.

## 2. Five-Step Curation Workflow (`Audit → Propose → Execute → Verify → Sync`)

### Step 1 — Read-Only Inventory & Health Audit
1. Bootstrap IWE access via `iwe-kb-bootstrap` (`AGENTS` + active profile).
2. Run the scoped inventory query (Section 3) to list all pages under `<ROOT>` with tags and structure.
3. **Full Anchor Re-Read (No Token Caps):** query all `anchor` pages under `<ROOT>` and retrieve them **in full via `iwe_retrieve` without `max_document_tokens` or `max_tokens` caps** (batch keys across calls rather than truncating).
4. Evaluate every `anchor` page on four diagnostic questions:
   1. **Current relevance:** is this still important, or should irrelevant detail be hidden/reframed?
   2. **Passed decision points:** which completed gates can be condensed into the adopted outcome?
   3. **Foldable details vs. core design preservation:** move procedures, round-by-round ablations, SHAs, and logs to `detail-log`/`Archive/`, **never** folding away core design, motivation, or active contract (extract those cleanly into an active core `anchor`).
   4. **Obsolete or contradictory state:** flag outdated numbers, parameter counts, or cross-anchor contradictions (also cross-check against repo `CONTRACT.yaml` if present).
5. Check five decay patterns: competing entrypoints, live-status boards in anchors, narrative bloat (raw SHAs/logs in anchors), context-free rules, and untagged superseded drafts.

### Step 2 — Classify & Propose Before Restructuring
Before root refactors or cross-page splits, present a concise alignment table to the human: proposed `anchor` map, lossless `detail-log`/`Archive/` extractions, in-place `archive` tags, and `[detail-log, operation]` *"read when..."* triggers. *(Routine log offloading or pre-approved hygiene may proceed directly.)*

### Step 3 — Serialized Lossless Execution via `iwe-page-editor`
Delegate all IWE mutations in a **single serialized pass**:
1. Create destination `detail-log` / `Archive/...` pages first with lossless transfer and parent backlinks.
2. Refactor parent `anchor` pages into clean narratives linking child pages and runbooks (cite explicit `human_decision` if updating any locked invariant).
3. Apply in-place tags with guarded `$set` frontmatter updates preserving existing `date`, `title`, `aliases`, and `tags`.
4. Enforce affirmative durable writing + Negative-Echo Lint (written for a zero-transcript reader).

### Step 4 — Verification Gate
Retrieve changed pages directly after `iwe-page-editor` finishes: verify the scoped `anchor` query returns the exact expected set, inspect single H1 + frontmatter + narrative clarity + Negative-Echo Lint, and confirm `iwe_stats` reports **0 broken links, 0 orphan warnings, and 0 similar-page warnings**.

### Step 5 — Sync Track A & Harness Config
1. Verify or create `<repo>/.agents/enduring-context.json`:
   ```json
   {
     "iwe_root": "<Exact IWE Root Key>",
     "anchor_tag": "anchor",
     "todo_tree": "TODO_TREE.md",
     "contract_file": "CONTRACT.yaml",
     "reload_scope": "supervisor_only",
     "supervisor_aliases": ["<project>-0", "<project>-0-agy"],
     "acp_reload_token_threshold": 20000
   }
   ```
2. Update affected `[iwe: ...]` pointers in `TODO_TREE.md` and rotate completed subtrees via `python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py archive --apply` when eligible.

## 3. Standard Scoped `iwe_query` Template

Replace `<ROOT>` with the exact IWE root key and pick the `tags` filter for the lookup:

```yaml
filter:
  $or:
    - $key: "<ROOT>"
    - $key:
        $startsWith: "<ROOT>/"
  tags: "anchor"   # omit for full inventory; use "archive" for archived;
                   # or { $all: ["detail-log", "operation"] } for subtype detail-logs
addFields:
  key: "$key"
  title: "$title"
limit: 50          # use 100 for full inventory or archive sweeps
```

## 4. Supervisor Delegation Handoff Pattern

When delegating tasks, assign the **minimum required reading set** (relevant `anchor` + task-specific `detail-log` keys), authorize expansion to linked pages, and require immediate conflict escalation:

> Confirm you hold up-to-date information from `<relevant anchor key(s) + task-specific detail-log key(s)>`. Re-read any absent or stale page **in full via `iwe_retrieve` without `max_document_tokens` or `max_tokens` caps** (batch calls rather than truncating). Expand to linked pages if needed; if any `detail-log` or source artifact conflicts with this brief or `CONTRACT.yaml`, **raise the discrepancy immediately** before proceeding.
