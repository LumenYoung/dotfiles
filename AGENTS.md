# Agents Guide

This repository syncs configuration into per-agent config directories via `destination.yaml`
(using `propogate_dotfiles.py`). Each top-level entry in the repo can be symlinked into
the destination path listed in `destination.yaml`.

## Cross-machine portability

This dotfiles repository is **cross-machine** (shared across hosts, usernames, and environments).
Every tracked config, script, skill, and package reference must remain portable:

- **No machine-specific absolute home paths** (e.g. `/home/<user>/...`) in tracked files. Use
  `$HOME`, `~`, `${XDG_CONFIG_HOME}` / `${XDG_STATE_HOME}`, or repo-relative paths instead.
- **No assumed external local checkouts** outside this repository (e.g. `~/git/<repo>/...` or
  `../../git/<repo>/...`). External dependencies must use one of:
  1. Remote package sources (`npm:...`, `git:...`) when the host tool supports them;
  2. A git submodule inside this repository (pinned in `.gitmodules` and initialized by
     `mise run ensure-submodules`) when a tool needs a local path or monorepo subdirectory
     (e.g. `SoL-Pi/src/model-switch/pi`, `SoL-Pi/src/swarm`);
  3. A reproducible `mise` task wired into `mise.toml` (`[tasks.setup]` / `install/setup.bash`).
- **No committed secrets or host-only state** (API keys, private URLs/tokens, `trustedWorkspaces`,
  runtime caches). Reference environment variables or generate host-local files outside git.

## Skills strategy

This repo has four distinct skill roles:

1. **Project-local skills for this dotfiles repo** live under `.agents/skills/`.
   Use these for instructions that only make sense when an agent is working in this repo
   (for example, `dotfiles-skill-creator` and `dotfiles-maintenance`). Pi discovers
   `.agents/skills/` from the cwd and ancestors, and Codex also supports the `.agents`
   skills convention.
2. **Governed globally shared skills** live under `skills/global/`. These are the shared
   skills this repo maintains for use outside this repo. Expose them to agent skill roots with
   repo-internal relative symlinks, e.g. `codex/skills/global -> ../../skills/global`.
3. **Externally maintained vendored skills/packages** live under `skills/vendor/`. Use this
   for upstream repos tracked as submodules. Expose the actual skill directory through
   `skills/global/` when it should be globally available. A vendor may instead have thin,
   Pi-only adapters under `pi-agent/skills/` when Pi-specific explicit-invocation behavior is
   required; the adapters keep visibility policy local while canonical workflow content remains
   upstream.
4. **Opt-in skills** live under `optin-skills/<project>/`. These are intentionally outside auto-discovered
   agent skill roots and are mapped to `~/.config/optin-skills` for explicit CLI use such as
   `pi --skill ~/.config/optin-skills/<project>/...` or wrapper functions like `pi-marimo`.
   Pi extensions may conditionally expose adapters from this root after verifying the runtime
   environment; do not also link these adapters into auto-discovered skill roots.

Keep **agent-specific skills separate**. Codex keeps its own skills under `codex/skills/`
and may install additional Codex system/user skills there; do not treat `codex/skills/` as
the governed shared-skill source of truth. Pi-specific skills can live under `pi-agent/skills/`.
The whole Pi agent directory is managed at `pi-agent/`, including global instructions,
subagent definitions, MCP config, settings, extensions, scripts, and ignored runtime state.

If we introduce additional shared skill packs in the future, add them under `skills/` and
symlink/configure as needed. Agent-specific skills stay in that agent’s own directory.

## Herdr skill routing

`optin-skills/herdr/` contains thin Pi adapters for Herdr app, herdr-core, and the older
`herdr` CLI. `pi-agent/extensions/herdr-context.ts` verifies inherited caller context at
session initialization, injects the matching environment instructions, and exposes only the
matching adapter through `resources_discover`. Unconfirmed or conflicting context gets no
Herdr skill. `/reload` repeats detection; inherited terminal context does not establish that
a nested or headless agent owns a separate visible pane. For Antigravity (`agy`),
`gemini/config/plugins/herdr-context/` performs the same read-only verification in a
`SessionStart` hook, injects `<herdr_environment>`, and points only to the verified adapter
path under `~/.config/optin-skills/herdr/`.

The existing `optin-skills` mapping propagates these adapters to
`~/.config/optin-skills/herdr/`. Keep their detailed guidance in the installed CLI manuals,
not copied into the adapters or global Pi instructions. `mise run install-herdr-agent-skill`
installs the upstream older Herdr skill only in Codex's skill root and archives a recognized
legacy installation at `~/.agents/skills/herdr/` under
`${XDG_STATE_HOME:-$HOME/.local/state}/dotfiles/herdr-skills/` to remove unconditional Pi
discovery without deleting the skill. An unrecognized shared installation requires manual
relocation outside skill roots.

## Propagation behavior

- `propogate_dotfiles.py` reads `destination.yaml` and symlinks each repo entry into its
  destination path. It operates on **top-level entries** only.
- `--core` propagates daily shell/editor configs. `--agents` propagates Codex,
  OpenCode, T3 Code, related systemd user units, helper binaries used by agents,
  and the whole Pi agent directory.
- `.agents/skills/` is intentionally not propagated globally; it is project-local.
- `skills/global/` is intentionally not propagated directly to a home-directory path; it is
  exposed through relative symlinks inside each agent's skill root.
- `skills/vendor/` is for externally maintained upstream repos/submodules. Governed exposure
  still happens through `skills/global/` symlinks.
- `optin-skills/` is propagated to `~/.config/optin-skills` and can be included by both `--core`
  and `--agents` because shell wrappers may reference it while agent commands consume it.
- `mcp/` is propagated to `~/.config/mcp` by `--agents`. Keep shared MCP server definitions, adapter policy, the shared IWE stdio↔HTTP proxy (`mcp/iwe-mcp-proxy.mjs`, which adds client-side `content_path` on `iwe_create`/`iwe_update`, `iwe_patch` backed by raw `iwe://documents/{key}` + `iwe_update`, and stateless `<iwe_kb_profile>` attachment on `AGENTS` bootstrap reads), and the shared data-driven profile resolver (`mcp/iwe-profile-resolver.mjs`, which reads `AGENTS` + its `profile_keys` frontmatter at runtime with per-key SHA-256 disk caching under `~/.cache/iwe-profile/`) in `mcp/` so Paseo's per-session `--mcp-config` override does not hide them and Pi + Antigravity expose identical IWE tools and profile injection without hardcoding private vault structure in git. `mcp/mcp.json` uses the adapter/shared schema, not Pi's native `mcp.json` schema; store credentials only as environment-variable references.
- `pi-acp.json` is propagated to `~/.pi/acp.json` by `--agents`; ACP reads global settings outside the managed agent directory.
- Each agent may still have its own skill directory for agent-specific or tool-installed skills.

## Current agent paths

- Codex: `~/.codex` → `dotfiles/codex` (superpowers symlinked)
- Gemini: `~/.gemini` → `dotfiles/gemini` (superpowers symlinked)
- OpenCode: `~/.config/opencode` → `dotfiles/opencode` (superpowers symlinked)
- Pi: `~/.pi/agent` → `dotfiles/pi-agent`
  - Vendored SoL-Pi submodule: `pi-agent/vendor/SoL-Pi` (initialized via `mise run ensure-submodules`; exposes v1 `./vendor/SoL-Pi`, v2 Model Switch via `pi-agent/extensions/sol-pi-model-switch.ts` with `/ms` toggle, automatic suppression in Supervisor sessions, allowlisted portable targets `astra→terra` / `sol→luna` / `opus→haiku` without arbitrary cheapest-model fallback, and host-local override via `~/.config/sol-pi-model-switch/local.json`, and Swarm CLI via `mise run install-sol-pi-swarm` into `~/.local/bin/sol-pi-swarm` with host-local `~/.config/sol-pi-swarm/` keys/config)
- Project-local skills: `dotfiles/.agents/skills`
- Governed global skills source: `dotfiles/skills/global`
- Vendored upstream skill/package source: `dotfiles/skills/vendor`
- Opt-in skill source: `dotfiles/optin-skills` → `~/.config/optin-skills`
- Relative shared-skill links:
  - `codex/skills/global` → `../../skills/global`
  - `pi-agent/skills/global` → `../../skills/global`
  - `claude/skills/global` → `../../skills/global`
  - `gemini/config/skills/<skill>` → `../../../skills/global/<skill>` (Antigravity `agy` scans `~/.gemini/config/skills/` one level deep, so each shared skill is linked directly under `gemini/config/skills/`; plugin-scoped skills stay under `gemini/config/plugins/<plugin>/`)
- Antigravity (`agy`) managed plugins under `gemini/config/plugins/`:
  - `pi-intercom`: native `pi-intercom` broker integration (MCP server, hooks, `/alias`, Herdr idle wake)
  - `iwe`: IWE MCP plugin symlinking `src/iwe-mcp-proxy.mjs` → `../../../../../mcp/iwe-mcp-proxy.mjs` and `src/iwe-profile-resolver.mjs` → `../../../../../mcp/iwe-profile-resolver.mjs` (shared stdio↔HTTP proxy with `content_path` + `iwe_patch`, `SessionStart` `<iwe_kb_profile>` hook via `hooks.json`, no secrets or private vault paths in git), IWE workflow rules, and `iwe-searcher`/`iwe-page-editor` subagents
  - `global-rules`: universal agent guidelines ported from `pi-agent/AGENTS.md`
  - `enduring-context`: SessionStart & post-compaction CHECKPOINT reload hooks for supervisor sessions (supports alias/env matching and `agy --agent supervisor`)
  - `herdr-context`: read-only Herdr environment verification and adapter guidance at SessionStart
  - `impl-review`: read-only implementation verification (`impl-reality-checker`) and quality/simplicity review (`impl-quality-reviewer`) subagents plus parent delegation rules (model `inherit`, read-only IWE access)
- Antigravity (`agy`) managed custom main agents under `gemini/config/agents/`:
  - `supervisor/agent.md`: `agy --agent supervisor` compaction-proof Agent Team Supervisor main agent (preloads `open-branch-tracker` and `enduring-context-curator`, keeps full native + MCP + IWE subagent toolset); paired with Pi's `pi-agent/extensions/supervisor-role.ts` (`/assign-supervisor` & `/unassign-supervisor`)
- Antigravity (`agy`) local-only settings: keep `trustedWorkspaces` intact in the local working tree of `gemini/antigravity-cli/settings.json` (do not delete it locally), and never stage, commit, or push `trustedWorkspaces` entries to git.

Update this document whenever the skills layout or propagation rules change.
