---
name: anti-drift-contract
description: Cross-project, language-agnostic anti-drift contract workflow (Work/AntiDriftMechanism). Use when authoring or updating a repo-root CONTRACT.yaml (and optional track includes), authoring a Supervisor-frozen per-experiment SPEC.yaml under experiments/, running a Pre-Dispatch Contract-Diff check before major training/data-freeze/eval/release runs, or executing an Event-Driven Drift Audit across IWE Anchors, CONTRACT.yaml, SPEC.yaml, and Active Code.
---

# Anti-Drift Contract Workflow

Pillar 3 of `Work/AgentTeamWorkflow` (canonical spec: `Work/AntiDriftMechanism`), paired with `Work/AgentTeamSupervisorWorkflow` and `Work/EnduringContextPreserving`.

## 1. Volatility-Tiered SSoT Boundary (Anti-Churn Discipline)

Separate artifacts strictly by **change frequency** so mutable run state never pollutes durable architecture docs:

| Layer | Location & Owner | Owns | Hard Boundary |
|---|---|---|---|
| **Semantic Memory** | IWE `anchor` pages (Human/Supervisor via `iwe-page-editor`) | **Why, Architecture, 4-element Decisions** (`Decision / Scope / Context & Rationale / Revisit`) | Never store ephemeral pre-run SHAs, candidate census digests, or in-flight budget caps in `anchor` pages. |
| **Post-Run Archive** | IWE `detail-log` pages | Verified post-closeout results, metrics, receipts, and troubleshooting | Written once after verification/closeout, not as a live pre-run scratchpad. |
| **Project Constitution** | Repo-root `CONTRACT.yaml` (Human-owned; read-only to agents) | **What — Frozen Global & Track Invariants** + expiring `overrides:` | **All frozen invariants are strictly blocking** (no `advisory` dilution). Never modify without explicit human authorization. |
| **Run Spec (Opt-In)** | Git-tracked `experiments/<id>/SPEC.yaml` (Supervisor sole `--only` committer; Worker read-only) | **Per-run executable pins** (track, contract digest, inputs/SHAs, arms, cumulative budget + `cap_amendments`, gates) | Never placed in gitignored `/runs/`. Cannot waive `CONTRACT.yaml`. |
| **Working Memory** | Local `TODO_TREE.md` (gitignored) | Active branch status + lightweight `[spec:]`, `[artifact:]`, `[iwe:]` pointers | Convenience pointer only; `SPEC.yaml` owns `track:` as SSoT. |

## 2. Frozen `CONTRACT.yaml` Schema (v2 — Atomic & Track-Scoped)

Keep `global` **strictly implementation/model-agnostic** (semantic invariants shared across tracks) and put model/backend-specific IDs or bindings strictly in `tracks`. Small repos stay single-file; large multi-track repos may split **only at track granularity** via `includes: [tracks/<track>.yaml]` (automatically reloaded by Pi & Antigravity `enduring-context` hooks).

Keep each `INV-*` **atomic** (avoid 1,000-character compound paragraphs):

```yaml
version: 2
project: "<project-name>"

# Optional for large multi-track repos (track-level split only; never dozens of fragments):
# includes:
#   - tracks/<track-name>.yaml

global:
  - id: "INV-<DOMAIN>-<ATOMIC-NAME>"
    statement: "<Short verifiable affirmative invariant>"
    source_anchor: "<Exact IWE anchor key>"
    rules:                                # Optional: atomic sub-clauses for individual PASS/FAIL
      - "<Concrete verifiable clause>"
    scenarios:                            # Optional: Given/When/Then; exact wire/serialization/state-machine
      - given: "<Context / state>"        # protocols MUST include a verbatim rendered golden fixture
        when: "<Trigger / input>"         # plus exact field/position/mask expectations
        then: "<Exact expected output>"
    forbid:                               # Optional: retired paths/tokens (scoped strictly to ACTIVE code,
      - "<Retired pattern or legacy path>"# never historical runs/ or Archive/ evidence)
    verify:                               # Optional: named git-reviewed contract tests/validators
      - "tests/test_contract.py::test_..."# (never arbitrary inline shell commands)
    check_hint: "<Files, config keys, or runtime outputs to inspect>"

tracks:
  <track-name>:
    inherits: global
    invariants:
      - id: "INV-<TRACK>-<ATOMIC-NAME>"
        statement: "<Track-specific invariant (model/backend IDs belong here, not in global)>"
        source_anchor: "<Exact IWE anchor key>"
        check_hint: "<Check pointer>"

overrides:
  - id: "OVR-YYYY-NNN"
    target: "INV-<DOMAIN>-<ATOMIC-NAME>"
    value: "<Exact approved exception value and scope>"
    reason: "<Why this temporary exception is required>"
    approved_by: "human"
    expires_after: "<Concrete milestone or completion gate>"
```

Every `override` MUST specify all five fields (`target`, `value`, `reason`, `approved_by`, `expires_after`). Remove expired overrides once their gate closes.

## 3. Opt-In Per-Experiment Run Spec (`experiments/<id>/SPEC.yaml`)

Use a git-tracked `experiments/<id>/SPEC.yaml` to bridge IWE design intention and launcher execution (**Declared authorization** vs. observed launcher WALs like `receipts/.../intent.json`):

### Risk-Proportional Trigger Threshold (Confirm Budget With Human)
- **Require `SPEC.yaml`:**
  1. Runs above the **human-confirmed compute/cost threshold** for the project (confirm with the human per project/milestone as budgets evolve) or multi-node / multi-lease runs;
  2. Frozen dataset/pack releases or public releases registered in IWE;
  3. Multi-arm A/B comparisons or promotion evaluations entering durable logs.
- **Skip `SPEC.yaml`:** low-cost/0-GPU refactors and prototypes, small single-pod smokes/probes below the human-confirmed budget threshold, and read-only surveys.

### Ownership, Git Discipline & Schema
- **One immutable reviewed plan revision per intended comparison** (multiple retries, jobs, and `TODO_TREE.md` children may reference it).
- **Sole committer:** Supervisor authors and commits via `git commit --only -- experiments/<id>/SPEC.yaml` (with human approval for major compute/direction/overrides). Freeze only at launch, pivot, or cap-amendment boundaries — never during 0-GPU prototyping. Execution Workers treat `SPEC.yaml` as **strictly read-only**.
- **Mid-run budget amendments:** bind the spec to a persistent `ledger_id` and record human-approved cap bumps in append-only `cap_amendments:` so billed spend is never reset and receipts directories are not rotated.

```yaml
id: "<experiment-slug>"
revision: 1
track: "<exact CONTRACT.yaml track>"      # SSoT for track (do not contradict in TODO_TREE.md)
contract_digest: "<git sha or sha256 of CONTRACT.yaml (+ active track include)>"
source_iwe: "<Exact IWE design/anchor key>"
ledger_id: "<persistent billing/receipts ledger id>"
approved_by: "supervisor | human"

inputs:                                   # Reference existing frozen manifests/checkpoints (do not copy)
  checkpoint_sha256: "<sha256>"
  dataset_manifest: "<path or sha256>"

arms:
  - name: "<arm-a>"
    config: "<exact pinned overrides / CLI args>"

budget:
  max_cumulative_cost: "<e.g. 200 GPU-h across all retries>"
  cap_amendments: []                      # Append-only: [{ new_cap, reason, approved_by: "human", date }]

invariants:                               # Experiment-local constraints (cannot waive CONTRACT.yaml)
  - id: "EXP-<NAME>"
    rule: "<Verifiable run-specific constraint>"

gates:
  - "<Pre-spend & closeout acceptance gates>"
stop_rules:
  - "<Concrete abort / stop-loss criteria>"
```

## 4. Pre-Dispatch Contract-Diff & Declared-vs-Resolved Check (Supervisors)

Run before dispatching any gated training run, data freeze, eval suite, or release:

1. **Identify active track & SSoT:** read repo `CONTRACT.yaml` (plus any referenced track `includes:` and active `overrides:`) and confirm current IWE `anchor` pages are loaded uncapped.
2. **Diff brief/spec against invariants:** check every model, data, protocol, threshold, budget, and hardware parameter against every applicable `INV-*` entry; re-check current `CONTRACT.yaml` and `overrides` expiry before every retry.
3. **Gate planned exceptions:** get human approval and record an expiring entry under `CONTRACT.yaml` `overrides:` **before** dispatching (`SPEC.yaml` can never waive `CONTRACT.yaml`).
4. **Pin independent authorization:** when `SPEC.yaml` applies, commit it (`git commit --only`), pass `(spec_path, git_sha)` in the dispatch brief (and link `[spec: experiments/<id>/SPEC.yaml]` in `TODO_TREE.md`), and have launchers validate resolved CLI/config args against the pinned `SPEC.yaml` **before compute spend**.
5. **Embed SSoT pointers in brief:** include the active `CONTRACT.yaml` track, pinned `SPEC.yaml` path + SHA (when applicable), required IWE `anchor` keys (uncapped), and `supervisor_alias`.

## 5. Event-Driven Drift Audit & Orthogonal Defenses

Trigger an independent read-only audit at three milestones (never blind polling):
- **Before freezing** a new dataset pack or release artifact;
- **Before launching** a gated training round or evaluation suite;
- **After** an architecture migration, backbone switch, or long-session compaction reload.

### Audit Steps (`IWE Anchors ↔ CONTRACT.yaml ↔ SPEC.yaml ↔ Active Code / Receipts`)

1. **Load all applicable sources independently:**
   - Retrieve scoped IWE `anchor` pages in full (no `max_document_tokens` / `max_tokens` caps).
   - Read repo-root `CONTRACT.yaml` (and any referenced track `includes:`), plus pinned `experiments/<id>/SPEC.yaml` (when applicable).
   - Inspect active code, configs, launchers, and observed launch receipts/outputs (e.g., `intent.json`, manifests, logs), scoping `forbid:` checks strictly to active code paths.
2. **Cross-check pairwise:**
   - **Anchors ↔ `CONTRACT.yaml`:** locked decisions match with no stale values or silent contradictions; no ephemeral pre-run SHAs/caps polluting `anchor` pages.
   - **`CONTRACT.yaml` + `SPEC.yaml` ↔ Active Code / Receipts:** verify every applicable `INV-*` and `EXP-*` against real code/resolved launch args/outputs (accounting for unexpired `overrides:`).
   - **Anchors ↔ Active Code:** catch uncontracted protocol/architecture divergences or reverse-pollution edits on `anchor` pages.
3. **Output a Contract Compliance Matrix:**

| Invariant ID | Expected (SSoT) | Observed (Code / Receipt / Output) | Status |
|---|---|---|---|
| `INV-...` / `EXP-...` | `<statement or rule>` | `<file:line or output>` | `PASS` \| `APPROVED_OVERRIDE` \| `FAIL` |

4. **Resolve before proceeding:** any `FAIL` blocks freeze/launch until either the code/launch args are fixed or the human/Supervisor explicitly authorizes a new reviewed revision.

### Spec ≠ Reality (Mandatory Orthogonal Defenses)
`CONTRACT.yaml` and `SPEC.yaml` are **authorization and drift fences**, never substitutes for runtime verification. For high-stakes pipelines, always pair them with:
1. **Cross-boundary parity contract tests** (e.g., producer == consumer / train == eval byte parity on exact wire protocols);
2. **Real-class integration tests** (not mocks that hide attribute or API mismatches);
3. **Fault-injection tests on cleanup/teardown/billing paths** (e.g., disk-full or network errors during `finally:`);
4. **Independent non-author adversarial audits** and minimal **live hardware / canary Step-1 gates** before scaling spend.
