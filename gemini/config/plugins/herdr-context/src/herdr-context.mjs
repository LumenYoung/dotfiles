import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PROBE_OPTIONS = { timeout: 1500, maxBuffer: 64 * 1024 };

function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// All probes are read-only, bounded, and explicitly targeted at inherited caller context.
export async function detectHerdrContext(env, exec) {
  const hasCore = Boolean(env.HC_TERMINAL_ID || env.HC_TERMINAL_SOCKET);
  const hasLegacy = Boolean(env.HERDR_ENV === "1" || env.HERDR_PANE_ID || env.HERDR_SOCKET_PATH);
  if (hasCore && hasLegacy) {
    return {
      kind: "unknown",
      reason: "Both herdr-core and older Herdr markers are inherited; no interface was selected.",
    };
  }
  if (!hasCore && !hasLegacy) return { kind: "none" };

  try {
    if (hasCore) {
      if (!nonempty(env.HC_TERMINAL_ID) || !nonempty(env.HC_TERMINAL_SOCKET)) {
        return {
          kind: "unknown",
          reason: "Core caller markers are incomplete; both terminal ID and socket are required.",
        };
      }
      // hc uses HC_SOCKET for lookup; HC_TERMINAL_SOCKET alone does not select its endpoint.
      const result = await exec(
        "env",
        [`HC_SOCKET=${env.HC_TERMINAL_SOCKET}`, "hc", "get", env.HC_TERMINAL_ID, "--json"],
        PROBE_OPTIONS,
      );
      if (result.killed || result.code !== 0) throw new Error("probe failed");
      const terminal = JSON.parse(result.stdout);
      if (!record(terminal) || terminal.address !== env.HC_TERMINAL_ID || terminal.state !== "live") {
        throw new Error("terminal identity or state not confirmed");
      }
      if (!record(terminal.labels)) throw new Error("terminal labels not confirmed");
      const labels = terminal.labels;
      const spaceId = labels["herdr.space"];
      const tabId = labels["herdr.tab"];
      if (nonempty(spaceId) && nonempty(tabId)) {
        return { kind: "herdr-app", terminalId: env.HC_TERMINAL_ID, spaceId, tabId };
      }
      if ("herdr.space" in labels || "herdr.tab" in labels) {
        return {
          kind: "unknown",
          reason: "The core terminal has incomplete Herdr app membership labels.",
        };
      }
      return { kind: "herdr-core", terminalId: env.HC_TERMINAL_ID };
    }

    if (env.HERDR_ENV !== "1" || !nonempty(env.HERDR_PANE_ID) || !nonempty(env.HERDR_SOCKET_PATH)) {
      return { kind: "unknown", reason: "Older Herdr caller markers are incomplete." };
    }
    // --current resolves inherited caller identity, including a pane moved since process startup.
    const result = await exec("herdr", ["pane", "current", "--current"], PROBE_OPTIONS);
    if (result.killed || result.code !== 0) throw new Error("probe failed");
    const response = JSON.parse(result.stdout);
    const pane = record(response) && record(response.result) ? response.result.pane : undefined;
    if (!record(pane) || !nonempty(pane.pane_id) || !nonempty(pane.workspace_id) || !nonempty(pane.tab_id)) {
      throw new Error("pane identity not confirmed");
    }
    return {
      kind: "herdr-legacy",
      paneId: pane.pane_id,
      workspaceId: pane.workspace_id,
      tabId: pane.tab_id,
    };
  } catch {
    return {
      kind: "unknown",
      reason: "Inherited Herdr context could not be verified (CLI unavailable, failed, timed out, or returned an invalid identity).",
    };
  }
}

export function buildHerdrInstructions(context, home = homedir(), appHome = process.env.HERDR_APP_HOME) {
  if (context.kind === "none") return undefined;
  if (context.kind === "unknown") {
    return [
      "Herdr environment: unconfirmed.",
      context.reason,
      "Do not claim this process is outside Herdr, choose a control interface, or target a focused pane on this evidence.",
      "If Herdr operations are requested, resolve the caller context with read-only checks or ask the user.",
    ].join("\n");
  }

  const skillPath = join(home, ".config", "optin-skills", "herdr", context.kind, "SKILL.md");
  const skillGuidance = existsSync(skillPath)
    ? `read ${JSON.stringify(skillPath)}`
    : `note that the Herdr skill adapter is missing at ${JSON.stringify(skillPath)} (propagate dotfiles optin-skills)`;

  const lines = [
    `Herdr environment: ${context.kind} (verified at session initialization).`,
    "The inherited caller context identifies a host terminal, not proof that this process owns a separate visible pane or is its foreground agent; nested/headless agents can inherit it.",
  ];

  if (context.kind === "herdr-legacy") {
    lines.push(
      `Caller pane/workspace/tab: ${JSON.stringify({ pane: context.paneId, workspace: context.workspaceId, tab: context.tabId })}.`,
      `Use the older \`herdr\` CLI, not \`herdr-app\` or \`hc\`. Before relevant operations, ${skillGuidance} and run \`herdr --skill\` for the installed CLI's manual.`,
      "Use `herdr pane current --current` for live caller identity (pane moves can change IDs); target --current or explicit returned IDs, never the UI-focused pane by default.",
      "Do not run bare `herdr` for discovery: it launches/attaches the TUI. Use `herdr --help` or the relevant command group's help.",
      "Privileged or interactive commands (sudo, password prompts, full-screen TUIs) may be run in a visible pane without an explicit request: open one new pane — or reuse the pane you already opened for this — as a side-by-side split (direction \"right\") of the calling pane, never the focused pane or a new tab; the person completes passwords and other interaction there.",
      "Split with `herdr pane split --current --direction right --cwd \"$PWD\" --no-focus` and read the new pane from `.result.pane.pane_id`; run commands with `herdr pane run <pane> \"<command>\"` and inspect with `herdr pane wait-output` / `herdr pane read`; reuse that pane for later privileged commands instead of splitting again.",
    );
  } else {
    lines.push(`Core terminal ID: ${JSON.stringify(context.terminalId)}. This is not a desktop pane ID or an older Herdr pane ID.`);
    if (context.kind === "herdr-app") {
      lines.push(
        `App membership labels: ${JSON.stringify({ space: context.spaceId, tab: context.tabId })}.`,
        "Use `herdr-app` for desktop spaces/tabs/panes and `hc` for core-terminal operations; do not apply the older `herdr` skill or its HERDR_ENV requirement.",
        `Before relevant operations, ${skillGuidance}; use \`herdr-app --skill\`, \`herdr-app commands\`, and \`hc --skill\` for installed-version guidance.`,
        `Before app configuration changes, read ${JSON.stringify(join(appHome || join(home, ".config", "herdr-app"), "AGENTS.md"))}. It is app-generated and overwritten at startup; do not edit it for persistent agent policy.`,
        "Privileged or interactive commands (sudo, password prompts, full-screen TUIs) may be run in a visible pane without an explicit request: open one new pane — or reuse the pane you already opened for this — as a side-by-side split (direction \"right\") of the pane showing this terminal, never the focused pane or a new tab; the person completes passwords and other interaction there. If no pane shows this terminal, ask the user instead of substituting another target.",
        "Find your pane with `herdr-app ls` (the terminal entry matching the core terminal ID above); `herdr-app do pane.split --direction right --pane <pane>` returns the new pane and terminal; run commands there with `HC_SOCKET=\"$HC_TERMINAL_SOCKET\" hc send <terminal> \"<command>\"` and read results with `hc read <terminal>`; reuse that terminal for later privileged commands instead of splitting again.",
      );
    } else {
      lines.push(
        "No Herdr app membership labels were found; only herdr-core context is confirmed. Do not infer desktop membership from `herdr-app status` or from the CLI being installed.",
        `Before relevant terminal operations, ${skillGuidance} and run \`hc --skill\`. Do not substitute the older \`herdr\` CLI or desktop pane commands.`,
      );
    }
    lines.push('Bind core lookups to the inherited endpoint: `HC_SOCKET="$HC_TERMINAL_SOCKET" hc get "$HC_TERMINAL_ID" --json`. Use that endpoint for core operations; do not fall back to the default socket. Discover app pane mappings explicitly when needed; never substitute the focused pane.');
  }

  const paneUse = context.kind === "herdr-app" || context.kind === "herdr-legacy"
    ? ", and for privileged or interactive commands in your own pane as described above"
    : "";
  lines.push(
    `Use Herdr control for terminal or pane operations the user requests${paneUse}. Otherwise leave panes and tabs alone — environment awareness is context, not authorization.`,
    "Inspect targets before sending input. Do not close other people's panes, stop servers, or restart Herdr without explicit authorization; avoid focus changes unless requested.",
    "Detection runs at session initialization; recheck live IDs before mutations if topology may have changed.",
  );
  return lines.join("\n");
}
