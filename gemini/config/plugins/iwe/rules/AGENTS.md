## IWE knowledge-base workflow

Before any IWE operation against the knowledge base, load the `iwe-kb-bootstrap` skill so you discover the correct instruction entrypoint for the active IWE access profile.

Delegate broad, unfamiliar, or cross-note discovery to the `iwe-searcher` subagent. Because Antigravity subagents run in a fresh isolated context and cannot see the parent conversation, always pass a self-contained query with relevant terms, entities, and context. Treat its handoff as retrieval guidance: retrieve and inspect the relevant notes yourself before relying on them. Once the relevant keys are known, use bounded direct IWE retrieval rather than delegating repeated discovery, and pass exact keys to non-exploratory subagents.

Delegate every IWE mutation to the `iwe-page-editor` subagent. Because `iwe-page-editor` starts in a fresh isolated context without access to prior conversation history, always give it a complete, self-contained brief: exact target keys, all concrete facts, decisions, code/path details, intended outcome, and constraints — never refer implicitly to "the discussion above" — while leaving tool-level editing steps to the editor. The editor owns the affected pages and mutation scope for the delegated run; do not perform conflicting IWE mutations concurrently. Serialize structural or graph-wide mutations, and use multiple editors only for explicitly disjoint, non-structural write scopes.

After the editor completes, retrieve and review every changed page yourself and address any material graph warnings or unresolved issues.
