---
name: pi-intercom
description: Coordinate with local Pi and Antigravity sessions over pi-intercom: discover peers, set session aliases, send updates, ask blocking questions, reply to pending asks, or wait for peer messages.
---

# pi-intercom Coordination

Use the `intercom` tool exposed by the `pi-intercom` MCP server to coordinate with other live Pi and Antigravity sessions on this machine.

## Common Operations

- **Set or check this session's name**: `intercom({ action: "alias", name: "gemini-reviewer" })` (or `/alias gemini-reviewer`). Aliases persist per conversation across `--resume` / `-c`.
- **List peers**: `intercom({ action: "list" })` or `intercom({ action: "list-cwd" })`.
- **Notify a peer (non-blocking)**: `intercom({ action: "send", to: "<alias-or-id>", message: "..." })`. Pass `noWake: true` for FYI updates that do not need an immediate turn.
- **Ask and wait for a reply**: `intercom({ action: "ask", to: "<alias-or-id>", message: "..." })`.
- **Reply to a pending ask**: `intercom({ action: "reply", message: "..." })` (include `replyTo` or `to` if multiple asks are pending).
- **Check pending asks / unread mail**: `intercom({ action: "pending" })` or `intercom({ action: "inbox" })`.
- **Park and wait for the next message**: `intercom({ action: "wait", timeoutMs: 120000 })`.
- **Check connection & identity**: `intercom({ action: "status" })`.

## Best Practices

- Re-run `list` before reusing an old session ID; prefer the short ID in parentheses if two sessions share a name.
- Never message yourself.
- **Minimize idle wakes**: Pass `noWake: true` on `send` for FYI/status updates, ACKs, intermediate CCs (e.g. "submitted to reviewer"), or minor corrections — especially when copying a Supervisor. Only wake an idle peer for blocking escalations, needed decisions/dispatches, or final consolidated verdicts, and batch related review findings into one message rather than multiple rapid sends.
- Keep messages concise and self-contained; include file paths and structured `attachments` when sharing code snippets or context.
