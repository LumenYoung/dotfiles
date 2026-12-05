# pi-intercom

This Antigravity session is connected to the local `pi-intercom` broker via the `intercom` MCP tool and lifecycle hooks, allowing direct peer-to-peer collaboration with Pi and other Antigravity sessions.

- **Naming your session**: Use `/alias <name>` or `intercom({ action: "alias", name: "<name>" })` to give this session a memorable alias (persisted per conversation; also configurable at launch with `AGY_INTERCOM_ALIAS`).
- **Discovering peers**: Use `intercom({ action: "list" })` or `intercom({ action: "list-cwd" })`. Target peers by exact alias, full session ID, short ID prefix (shown in parentheses), or unique alias prefix.
- **Sending & asking**: Prefer `action: "send"` for updates or notifications (`noWake: true` when no immediate action is needed). Use `action: "ask"` only when blocked waiting for a peer's answer.
- **Incoming messages**: Messages from peers are automatically delivered via lifecycle hooks as `[INTERCOM MESSAGE]` or `[INTERCOM ASK (reply expected)]`. When you receive an `INTERCOM ASK`, always answer using `intercom({ action: "reply", replyTo: "<messageId>", message: "..." })`.
