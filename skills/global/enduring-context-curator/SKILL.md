---
name: enduring-context-curator
description: Curate, audit, bootstrap, and periodically restructure a project's IWE knowledge tree under Work/EnduringContextPreserving (Track B Semantic Memory, paired with open-branch-tracker Track A Working Memory). Use when initializing enduring context for a repo, auditing outdated root or architecture pages, splitting bloated anchors into detail-log or Archive pages, or verifying scoped anchor discovery.
---

# Enduring Context Curator (IWE Project Tree — Track B)

Part of the **Enduring Context** dual-track series (canonical spec: `Work/EnduringContextPreserving`):
- **Track A · Working Memory:** `open-branch-tracker` (`TODO_TREE.md` / `TODO_TREE_ARCHIVE.md`) — tracks live execution state (`[OPEN]` / `[RUNNING]` / `[WAITING]` / `[PAUSED]` / `[DONE]`), dispatch timestamps, and completion gates.
- **Track B · Semantic Memory (this skill):** `enduring-context-curator` — keeps a project's IWE knowledge tree readable, structured, and compact across long multi-agent lifecycles, restarts, and compactions.

Use this skill in two modes:
- **Bootstrap Mode:** Onboarding a project to Enduring Context (create `.agents/enduring-context.json`, establish the root Project Hub, tag initial `anchor` pages, wire `TODO_TREE.md`).
- **Periodic Hygiene Mode:** Scheduled or milestone-driven cleanup when root/architecture pages accumulate stale progress logs, overlapping entrypoints, or heavy verification tables.

---

## 1. Dual-Track Boundary & Information Architecture

### Working Memory vs. Semantic Memory
- Keep live status lists ("in progress as of date X", pending schedules, agent nudges) strictly in `TODO_TREE.md`.
- Keep durable architecture, motivation, milestone conclusions, scoped decisions, and curated navigation in IWE.

### Three Role Tiers + Orthogonal `detail-log` Content Kinds

| Tier Tag | Role | Authoring & Placement Rule |
|---|---|---|
| `anchor` | **Coherent Narrative Anchor** (loaded by supervisor on start/compaction) | Together, a project's `anchor` pages cover every important part of the project; complex subdomains naturally span multiple `anchor` pages. Each page tells one self-contained story: **(1) why this part exists, (2) what happened here, (3) what was done and achieved, (4) how it connects to other parts**. The project root page serves as the top-level Project Hub (`anchor`). |
| `detail-log` | **On-Demand Supporting Detail** (separate from automatic reload) | Combine `detail-log` with one orthogonal content-kind tag: **`operation`** (runbooks, cluster/GPU launch manuals, SOPs — referenced from core `anchor` pages with explicit *"read when..."* triggers), **`experiment`** (round-by-round experiment logs, ablation tables, SHA manifests, pod receipts), **`implementation`** (low-level code, tensor, and pipeline mechanics), or **`background`** (domain background, literature surveys, design reasoning / trade-off deep dives). |
| `archive` | **Historical Reference** | Tag existing superseded pages **in place** to preserve stable paths and links. Place freshly extracted historical sections under a project `Archive/` subfolder (e.g., `<Root>/Archive/<Page>`). |

### Four-Element Embedded Decisions
Record durable architectural, data, or process decisions inside the matching scoped `anchor` page with all four elements:
1. **Decision** — the adopted rule or choice.
2. **Scope** — where it applies (subsystems, datasets, models, or phases).
3. **Context & Rationale** — why it was chosen, with links to supporting evidence or `detail-log` pages.
4. **Revisit / Expiry Condition** — concrete trigger that should cause future readers to question or supersede it.

---

## 2. Five-Step Curation Workflow (`Audit → Propose → Execute → Verify → Sync`)

### Step 1 — Read-Only Inventory & Health Audit
1. Bootstrap IWE access via `iwe-kb-bootstrap` (retrieve `AGENTS` and the active profile).
2. Run the project-scoped inventory query (Section 3, Query A) to list every page under `<IWE_ROOT>` with path, line count, date, tags, and H2 headings.
3. **Full Anchor Re-Read (No Token Caps):** When the user asks to clean up or audit the core pages, run Query B to discover every `anchor` page and retrieve **all `anchor` pages in full** via `iwe_retrieve` **without `max_document_tokens` or `max_tokens` caps** (batch keys across multiple calls rather than truncating).
4. **Evaluate every `anchor` page through four explicit diagnostic questions:**
   1. **Current relevance:** Is what is mentioned here still important? If not, is there a clearer framing that hides currently irrelevant details?
   2. **Passed decision points:** Which decision gates or milestones have already passed and can now be retired or condensed into the adopted outcome?
   3. **Foldable details vs. core design preservation:** Which experimental procedures, round-by-round ablations, SHAs, and run logs should be folded into `detail-log` or `Archive/` pages? **Hard preservation boundary:** when demoting or splitting an `anchor` (for example, moving a finished PoC line into `detail-log`), **only fold out its experimental process and historical logs** — its **unambiguous core design, motivation/starting point, and active contract** MUST be extracted cleanly into an active core `anchor` (under `System Design/` or a dedicated core design `anchor`) rather than reduced to a vague one-liner.
   4. **Obsolete or contradictory state:** Which designs, numbers, parameter counts, or active-baseline claims are already obsolete or mutually contradictory across `anchor` pages?
5. Cross-check against five structural decay patterns:
   - **Competing entrypoints** (e.g., root page, old plan page, and design page all claiming to be the hub).
   - **Stale live-status boards** inside architecture `anchor` pages (belongs in `TODO_TREE.md`).
   - **Narrative bloat** (`anchor` pages mixing story prose with raw SHA checklists, pod logs, or exhaustive per-run tables).
   - **Context-free rules** (decisions missing scope, rationale, or revisit conditions).
   - **Unclassified superseded drafts** lacking `archive` tags and polluting search results.

### Step 2 — Classify & Propose Before Restructuring
Before executing structural rewrites, root refactors, or cross-page splits, present a concise restructuring table to the human for alignment:
- **Proposed `anchor` narrative map** (covering root hub, infrastructure/specs, and active workstreams).
- **Lossless extractions** (source page → target `detail-log` or `Archive/` child page).
- **In-place `archive` pages** (old drafts/plans kept at original keys).
- **Operational manuals (`[detail-log, operation]`)** and the exact *"read when..."* trigger links to add in core `anchor` pages.

*(Routine single-page log offloading or already-approved periodic hygiene may proceed directly.)*

### Step 3 — Serialized Lossless Execution via `iwe-page-editor`
Delegate all IWE mutations to `iwe-page-editor` in a **single serialized pass** (never run conflicting structural editors concurrently):
1. **Create destination pages first** (`Experiment Log`, `Archive/...`) with verbatim lossless transfer of historical or audit detail, including backlinks to the parent `anchor`.
2. **Refactor/rewrite parent `anchor` pages** into clean narratives linking to the new child pages and operational manuals.
3. **Apply in-place tags without body churn** using narrow guarded `iwe_query` frontmatter updates (`$set`), preserving all existing `date`, `title`, `aliases`, and pre-existing `tags`.
4. **Enforce affirmative writing + Negative-Echo Lint**: write for a reader who has never seen the triggering conversation; state the adopted design affirmatively and remove orphan negations or chat-obedience echoes.

### Step 4 — Verification Gate
Retrieve and review changed pages directly after `iwe-page-editor` completes:
1. Run the scoped `anchor` query (Section 3, Query B) and verify the exact expected `anchor` set returns cleanly.
2. Inspect rewritten and newly created pages for single H1 immediately after frontmatter, preserved frontmatter fields, narrative clarity, and clean Negative-Echo Lint.
3. Confirm `iwe_stats` reports **0 broken links**, **0 orphan warnings**, and **0 similar-page warnings** across the curated scope.

### Step 5 — Sync Track A (`open-branch-tracker`) & Harness Config
1. Verify or create `<repo>/.agents/enduring-context.json`:
   ```json
   {
     "iwe_root": "<Exact IWE Root Key>",
     "anchor_tag": "anchor",
     "todo_tree": "TODO_TREE.md",
     "reload_scope": "supervisor_only",
     "supervisor_aliases": ["<project>-0", "<project>-0-agy"],
     "acp_reload_token_threshold": 20000
   }
   ```
2. Update any `[iwe: ...]` pointers in `TODO_TREE.md` affected by page splits or renames.
3. Rotate eligible completed subtrees via `python3 ~/.pi/agent/skills/global/open-branch-tracker/scripts/todo_tree.py archive --apply` when appropriate.

---

## 3. Standard `iwe_query` Diagnostic Templates

Replace `<ROOT>` with the project's exact IWE root key (e.g., `Jev based Image Compression and Dynamic Vision`).

### Query A — Full Project Inventory
```yaml
filter:
  $or:
    - $key: "<ROOT>"
    - $key:
        $startsWith: "<ROOT>/"
addFields:
  key: "$key"
  title: "$title"
limit: 100
```

### Query B — Scoped `anchor` Set Verification (Supervisor Reload Query)
```yaml
filter:
  $or:
    - $key: "<ROOT>"
    - $key:
        $startsWith: "<ROOT>/"
  tags: "anchor"
addFields:
  key: "$key"
  title: "$title"
limit: 50
```

### Query C — Subtype `detail-log` Lookup (`operation` | `experiment` | `implementation` | `background`)
```yaml
filter:
  $or:
    - $key: "<ROOT>"
    - $key:
        $startsWith: "<ROOT>/"
  tags:
    $all: ["detail-log", "operation"]
addFields:
  key: "$key"
  title: "$title"
limit: 50
```

### Query D — Archived Pages Under Project Scope
```yaml
filter:
  $or:
    - $key: "<ROOT>"
    - $key:
        $startsWith: "<ROOT>/"
  tags: "archive"
addFields:
  key: "$key"
  title: "$title"
limit: 100
```

---

## 4. Supervisor Delegation Handoff Pattern

When delegating a task to a worker or subagent, assign the **minimum required reading set** tailored to that task — both the relevant core `anchor` page key(s) **and** the specific task-relevant `detail-log` page key(s) (`operation`, `experiment`, `implementation`, or `background`) — while authorizing the worker/subagent to expand its reading as needed and requiring it to raise any conflict against the supervisor's understanding:

> Confirm you hold up-to-date information from `<minimum required reading set: relevant anchor page key(s) + task-specific detail-log page key(s)>`. Re-read any page that is absent or stale in your current context **in full via `iwe_retrieve` without `max_document_tokens` or `max_tokens` caps** (batch keys across multiple calls if needed rather than truncating). You may expand your reading to linked pages if needed to ensure complete understanding; if any detail in the `detail-log` or source artifacts conflicts with this brief's assumptions or understanding, **raise the discrepancy immediately** before proceeding.
