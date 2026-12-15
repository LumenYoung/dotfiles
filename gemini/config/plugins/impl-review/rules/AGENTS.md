## Implementation review subagents

After substantial implementation work, invoke `impl-reality-checker` and `impl-quality-reviewer` in parallel via `invoke_subagent` (`Workspace: "inherit"`, `Model: "inherit"` unless requested otherwise) to verify the work runs as claimed and is not over-engineered. For small, localized changes, test and inspect directly when faster and sufficient.

Because subagents start in a fresh isolated context, always pass a self-contained brief containing:
- Exact user requirement, claimed completion, acceptance criteria, and changed files / diff scope.
- Exact commands, entry points, configs, artifacts, and environment assumptions (venv/conda/uv, GPU, creds, services).
- **Anti-drift SSoT inputs (required for `impl-reality-checker`):** active `CONTRACT.yaml` track (if repo-root `CONTRACT.yaml` exists), pinned `experiments/<id>/SPEC.yaml` path + git SHA (when the run uses a per-experiment spec), relevant IWE `anchor` keys/query (for uncapped full retrieval) plus any task-relevant `detail-log` keys, and `supervisor_alias` (in multi-agent teams).

Standing escalation & post-delivery audit rules:
- **Post-delivery Cross-Agent Design & Intent Audit:** after delivering a major feature (trainer, rollout harness, reward evaluator, eval suite, data pipeline, etc.) and before substantial compute or milestone closure, trigger an independent peer audit (by an agent that did not author the feature) verifying optimization targets, rewards, masks, history formats, evaluation gates, and promotion criteria against core design intent in uncapped IWE docs and `CONTRACT.yaml` — not just passing tests.
- **Doc ambiguity & contradiction escalation:** whenever you or a reviewer spot an ambiguous, misreadable, or self-contradictory passage in project docs, specs, or IWE pages, never guess silently around it — escalate explicitly to `supervisor_alias` (or directly to the human if working solo) with exact file/page references and the conflicting interpretations.

After fixing reported issues, re-verify by messaging the existing idle reviewer via `send_message` when the same review thread still applies.
