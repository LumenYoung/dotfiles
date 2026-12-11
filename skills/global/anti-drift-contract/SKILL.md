---
name: anti-drift-contract
description: Cross-project, language-agnostic anti-drift contract workflow (Work/AntiDriftMechanism). Use when authoring or updating a repo-root CONTRACT.yaml, running a Pre-Dispatch Contract-Diff check before major training/data-freeze/eval/release runs, or executing an Event-Driven 3-Way Drift Audit (IWE Anchors <-> CONTRACT.yaml <-> Active Code).
---

# Anti-Drift Contract Workflow

Pillar 3 of `Work/AgentTeamWorkflow` (canonical spec: `Work/AntiDriftMechanism`), paired with `Work/AgentTeamSupervisorWorkflow` and `Work/EnduringContextPreserving`.

## 1. SSoT Boundary & Read-Only Discipline

- **IWE `anchor` pages** own **Why, Architecture, and 4-element Decisions** (`Decision / Scope / Context & Rationale / Revisit`).
- **Repo-root `CONTRACT.yaml`** owns **What — Frozen Invariants** (itemized, git-versioned, zero-MCP-dependency checklist).
- **Read-only to agents by default:** never modify `CONTRACT.yaml` unless the human explicitly authorizes an invariant update or approves an override.

## 2. Three-Tier `CONTRACT.yaml` Schema

Use `global` (shared constraints) + `tracks` (parallel track deltas inheriting `global`) + `overrides` (time-bounded, human-approved exceptions):

```yaml
version: 1
project: "<project-name>"

global:
  - id: "INV-<DOMAIN>-<NAME>"
    statement: "<Verifiable, affirmative invariant statement>"
    source_anchor: "<Exact IWE anchor key>"
    check_hint: "<Optional: files, config keys, or runtime output to inspect>"

tracks:
  <track-name>:
    inherits: global
    invariants:
      - id: "INV-<TRACK>-<NAME>"
        statement: "<Track-specific invariant>"
        source_anchor: "<Exact IWE anchor key>"
        check_hint: "<Optional check pointer>"

overrides:
  - id: "<short-slug>"
    target: "INV-<DOMAIN>-<NAME>"
    value: "<Exact approved exception value and scope>"
    reason: "<Why this temporary exception is required>"
    approved_by: "human"
    expires_after: "<Concrete milestone or completion gate>"
```

Every `override` MUST specify all five fields: `target`, `value`, `reason`, `approved_by`, and `expires_after`. Remove expired overrides once their gate closes.

## 3. Pre-Dispatch Contract-Diff Checklist (Supervisors)

Run before dispatching any major training run, data freeze, eval suite, or release:

1. **Identify active track & SSoT:** read repo `CONTRACT.yaml` (active track + `global` + active `overrides`) and confirm current IWE `anchor` pages are loaded uncapped.
2. **Diff brief against invariants:** check every model, data, protocol, threshold, budget, and hardware parameter in the dispatch brief against every applicable `INV-*` entry.
3. **Gate planned exceptions:** if the task intentionally deviates from any invariant, get human approval and record an expiring entry under `overrides:` **before** dispatching.
4. **Embed SSoT pointers in brief:** include the active `CONTRACT.yaml` track, required IWE `anchor` keys (instructing full uncapped retrieval), and `supervisor_alias` so workers and `impl-reality-checker` verify against SSoT directly.
5. **Sweep expired overrides:** verify no prior `expires_after` gate has passed with stale overrides left active.

## 4. Event-Driven 3-Way Drift Audit SOP

Trigger an independent read-only audit at three milestones (never blind polling):
- **Before freezing** a new dataset pack or release artifact;
- **Before launching** a new training round or evaluation suite;
- **After** an architecture migration, backbone switch, or long-session compaction reload.

### Audit Steps (`IWE Anchors ↔ CONTRACT.yaml ↔ Active Code`)

1. **Load all three sources independently:**
   - Retrieve all scoped IWE `anchor` pages in full (no `max_document_tokens` / `max_tokens` caps).
   - Read repo-root `CONTRACT.yaml` (all `global`, active `tracks`, and `overrides`).
   - Inspect active code, configs, launchers, and recent run manifests (using `check_hint` as starting points).
2. **Cross-check pairwise:**
   - **Anchors ↔ `CONTRACT.yaml`:** every locked decision in `anchor` pages appears accurately in `CONTRACT.yaml` with no stale values or silent contradictions.
   - **`CONTRACT.yaml` ↔ Active Code:** evaluate every applicable `INV-*` against real code/configs/outputs (not comments or README claims), accounting for valid unexpired `overrides`.
   - **Anchors ↔ Active Code:** catch uncontracted protocol/architecture divergences or reverse-pollution edits on `anchor` pages.
3. **Output a Contract Compliance Matrix:**

| Invariant ID | Expected (SSoT) | Observed (Code / Artifact) | Status |
|---|---|---|---|
| `INV-...` | `<statement>` | `<file:line or output>` | `PASS` \| `APPROVED_OVERRIDE` \| `FAIL` |

4. **Resolve before proceeding:** any `FAIL` blocks freeze/launch until either the code is fixed or the human explicitly authorizes a `CONTRACT.yaml` + `anchor` update (or expiring `override`).
