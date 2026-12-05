---
name: alias
description: Set or inspect this session's pi-intercom alias so Pi and Antigravity peers can address it by name. Usage: /alias <name> or /alias.
---

# Intercom Session Alias

Manage this session's `pi-intercom` alias.

- If the hook system message states that the alias was already updated or inspected for this `/alias` command, reply in one concise line with that result and do not call any tools.
- Otherwise:
  - If the user provided a new name, call `intercom({ action: "alias", name: "<name>" })` and confirm the new alias concisely.
  - If no name was provided, call `intercom({ action: "alias" })` to show the current alias and session ID, and mention usage `/alias <name>`.
