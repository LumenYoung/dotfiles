## Implementation review subagents

After substantial implementation work, invoke `impl-reality-checker` and `impl-quality-reviewer` in parallel via `invoke_subagent` (`Workspace: "inherit"`, `Model: "inherit"` unless requested otherwise) to verify the work runs as claimed and is not over-engineered. For small, localized changes, test and inspect directly when faster and sufficient.

Because subagents start in a fresh isolated context, always pass a self-contained brief containing:
- Exact user requirement, claimed completion, acceptance criteria, and changed files / diff scope.
- Exact commands, entry points, configs, artifacts, and environment assumptions (venv/conda/uv, GPU, creds, services).
- **Anti-drift SSoT inputs (required for `impl-reality-checker`):** active `CONTRACT.yaml` track (if repo-root `CONTRACT.yaml` exists), relevant IWE `anchor` keys/query (for uncapped full retrieval) plus any task-relevant `detail-log` keys, and `supervisor_alias` (in multi-agent teams).

After fixing reported issues, re-verify by messaging the existing idle reviewer via `send_message` when the same review thread still applies.
