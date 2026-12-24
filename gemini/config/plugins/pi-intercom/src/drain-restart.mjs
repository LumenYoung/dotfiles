#!/usr/bin/env node
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAgyResumeCommand,
  getHerdrResumeDir,
  readProcCmdline,
  shellQuoteArg,
} from "./herdr-resume.mjs";
import { sendIpcRequest } from "./ipc.mjs";
import { getIpcSocketPath, getSavedAlias, readMainConversationId } from "./state.mjs";
import {
  evaluateScreenSafety,
  extractPromptBoxText,
  inspectBackgroundTasks,
  isAgyVimModeEnabled,
} from "./wake.mjs";

export { evaluateScreenSafety, extractPromptBoxText, inspectBackgroundTasks };

const SAFE_IDLE_STATES = new Set([null, undefined, "idle", "done", "error"]);
const TIMER_RESTART_NOTICE = "there was a restart";
const SCREEN_READ_LINES = 20;
const PI_TOP_DIVIDER_RE = /^\s*─{10,}\s*$/;
const PI_BOTTOM_DIVIDER_RE = /^\s*─{10,}(?:\s+(INSERT|NORMAL|VISUAL|V-LINE|V-BLOCK|REPLACE))?\s*$/;
const PI_MODAL_RE = /\b(?:esc\s+(?:Cancel|back|close|to cancel)|enter\s+(?:View|Select|Confirm|to select))\b|↑\/↓\s+(?:Navigate|scroll)|↑↓\s+navigate/i;
const PI_FOOTER_ALIAS_RE = /\s+•\s+([^\s•]+)\s*$/;
const HC_INCOMPLETE_LINE_RE = /^\[hc\]\s+incomplete:/i;

function getHcEnv(env = process.env, { stripTerminalId = false } = {}) {
  const next = { ...env };
  const sock = env.HC_TERMINAL_SOCKET?.trim() || env.HC_SOCKET?.trim();
  if (sock) next.HC_SOCKET = sock;
  if (stripTerminalId) delete next.HC_TERMINAL_ID;
  return next;
}

function runCommand(bin, args, env, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    execFile(bin, args, { env, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        resolve({
          ok: false,
          code: typeof err.code === "number" ? err.code : 1,
          stdout: (stdout || "").trim(),
          stderr: (stderr || err.message || "").trim(),
        });
        return;
      }
      resolve({
        ok: true,
        code: 0,
        stdout: (stdout || "").trim(),
        stderr: (stderr || "").trim(),
      });
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function resolveAgyRestartCommand({
  terminalId,
  fgPid,
  env = process.env,
  readMainCid = readMainConversationId,
  readCmdline = readProcCmdline,
} = {}) {
  const liveCid = readMainCid(fgPid);
  const liveArgv = readCmdline(fgPid);
  const liveAlias = liveCid ? getSavedAlias(liveCid, env) : null;

  // Prefer live cmdline + active conversationId so any `/resume` or `/alias` done
  // since the last hook is reflected accurately.
  if (liveArgv && liveCid) {
    const cmd = buildAgyResumeCommand(liveArgv, liveCid);
    if (cmd) return { command: cmd, conversationId: liveCid, alias: liveAlias || null, source: "live_proc" };
  }

  // Fallback to per-terminal herdr-resume JSON written by pi-intercom hooks.
  const resumeFile = path.join(getHerdrResumeDir(env), `${terminalId}.json`);
  try {
    const saved = JSON.parse(fs.readFileSync(resumeFile, "utf-8"));
    if (saved?.agent === "agy" && typeof saved.command === "string" && saved.command.trim()) {
      const samePid = saved.pid === fgPid;
      const sameCid = liveCid && saved.sessionId === liveCid;
      if (samePid || sameCid || !liveCid) {
        return {
          command: saved.command.trim(),
          conversationId: saved.sessionId || liveCid || null,
          alias: saved.alias || liveAlias || null,
          source: "herdr_resume_file",
        };
      }
    }
  } catch {
    // Ignore missing or unreadable state file.
  }

  // Brand-new agy pane with no conversation yet: preserve launch flags (e.g. --agent supervisor).
  if (liveArgv) {
    const dummy = buildAgyResumeCommand(liveArgv, "__PLACEHOLDER__");
    if (dummy) {
      const bareCmd = dummy.replace(/\s+--resume\s+__PLACEHOLDER__$/, "");
      return { command: bareCmd, conversationId: null, alias: null, source: "live_argv_no_cid" };
    }
  }

  return null;
}

export function evaluatePiScreenSafety(screenText) {
  if (typeof screenText !== "string" || !screenText) {
    return { safe: false, reason: "empty_screen", vimMode: null };
  }
  const rawLines = screenText.split(/\r?\n/);
  while (rawLines.length > 0 && (!rawLines.at(-1).trim() || HC_INCOMPLETE_LINE_RE.test(rawLines.at(-1).trim()))) {
    rawLines.pop();
  }
  if (rawLines.length === 0) {
    return { safe: false, reason: "empty_screen", vimMode: null };
  }
  const cleaned = rawLines.join("\n");
  if (PI_MODAL_RE.test(cleaned)) {
    return { safe: false, reason: "tui_modal_open", vimMode: null };
  }

  const bottomLimit = rawLines.length - 1;
  let bottomIdx = -1;
  let vimMode = null;
  for (let i = bottomLimit; i >= Math.max(0, bottomLimit - 10); i--) {
    const m = rawLines[i].match(PI_BOTTOM_DIVIDER_RE);
    if (m) {
      bottomIdx = i;
      vimMode = m[1] || null;
      break;
    }
  }
  if (bottomIdx <= 0) {
    return { safe: false, reason: "prompt_not_visible", vimMode: null };
  }

  let topIdx = -1;
  for (let i = bottomIdx - 1; i >= Math.max(0, bottomIdx - 12); i--) {
    if (PI_TOP_DIVIDER_RE.test(rawLines[i])) {
      topIdx = i;
      break;
    }
  }
  if (topIdx < 0) {
    return { safe: false, reason: "prompt_not_visible", vimMode };
  }

  if (vimMode && vimMode !== "INSERT" && vimMode !== "NORMAL") {
    return { safe: false, reason: `pi_vim_${vimMode.toLowerCase()}`, vimMode };
  }

  const boxText = rawLines
    .slice(topIdx + 1, bottomIdx)
    .join("\n")
    .trim();
  if (boxText.length > 0) {
    return { safe: false, reason: "user_draft_present", vimMode };
  }

  return { safe: true, reason: "idle_empty_prompt", vimMode };
}

export function extractPiFooterAlias(screenText) {
  if (typeof screenText !== "string" || !screenText) return null;
  for (const line of screenText.split(/\r?\n/).slice(-6)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("~") && !trimmed.startsWith("/")) continue;
    const m = trimmed.match(PI_FOOTER_ALIAS_RE);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

export function resolvePiRestartCommand({ terminalId, fgPid, env = process.env } = {}) {
  const resumeFile = path.join(getHerdrResumeDir(env), `${terminalId}.json`);
  try {
    const saved = JSON.parse(fs.readFileSync(resumeFile, "utf-8"));
    if (saved?.agent === "pi" && typeof saved.command === "string" && saved.command.trim()) {
      const samePid = !fgPid || !saved.pid || saved.pid === fgPid;
      if (samePid) {
        return {
          command: saved.command.trim(),
          sessionId: saved.sessionId || null,
          alias: saved.alias || null,
          source: "herdr_resume_file",
        };
      }
    }
  } catch {
    // Ignore missing or unreadable state file.
  }
  return null;
}

export function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    help: false,
    switchQuery: null,
    only: null,
    exclude: new Set(),
    agents: new Set(["agy"]),
    piMode: "reload", // "reload" (in-place /reload) | "restart" (SIGTERM + resume)
    settleSec: 3,
    pollSec: 2,
    timeoutMin: 0, // 0 = wait until every snapshotted pane finishes (or Ctrl+C)
    watch: null, // null = auto (live watch when stdout is a TTY)
  };

  const applyAgentsSpec = (spec) => {
    const parts = spec.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const next = new Set();
    for (const part of parts) {
      if (part === "all") {
        next.add("agy");
        next.add("pi");
      } else if (part === "agy" || part === "antigravity") {
        next.add("agy");
      } else if (part === "pi") {
        next.add("pi");
      } else {
        throw new Error(`Unknown agent filter: ${part}`);
      }
    }
    if (next.size === 0) throw new Error("Agent filter cannot be empty.");
    opts.agents = next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--dry-run" || arg === "-n") opts.dryRun = true;
    else if (arg === "--watch") opts.watch = true;
    else if (arg === "--no-watch") opts.watch = false;
    else if (arg === "--with-pi" || arg === "--all") opts.agents = new Set(["agy", "pi"]);
    else if (arg === "--pi" || arg === "--pi-only") opts.agents = new Set(["pi"]);
    else if (arg === "--agents" && i + 1 < argv.length) applyAgentsSpec(argv[++i]);
    else if (arg.startsWith("--agents=")) applyAgentsSpec(arg.slice("--agents=".length));
    else if (arg === "--restart-pi") opts.piMode = "restart";
    else if (arg === "--pi-mode" && i + 1 < argv.length) {
      const m = argv[++i].trim().toLowerCase();
      if (m !== "reload" && m !== "restart") throw new Error(`Invalid --pi-mode: ${m}`);
      opts.piMode = m;
    } else if (arg.startsWith("--pi-mode=")) {
      const m = arg.slice("--pi-mode=".length).trim().toLowerCase();
      if (m !== "reload" && m !== "restart") throw new Error(`Invalid --pi-mode: ${m}`);
      opts.piMode = m;
    } else if (arg === "--switch" && i + 1 < argv.length) opts.switchQuery = argv[++i];
    else if (arg.startsWith("--switch=")) opts.switchQuery = arg.slice("--switch=".length);
    else if (arg === "--only" && i + 1 < argv.length) {
      opts.only = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith("--only=")) {
      opts.only = new Set(arg.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg === "--exclude" && i + 1 < argv.length) {
      for (const s of argv[++i].split(",").map((v) => v.trim()).filter(Boolean)) opts.exclude.add(s);
    } else if (arg.startsWith("--exclude=")) {
      for (const s of arg.slice("--exclude=".length).split(",").map((v) => v.trim()).filter(Boolean)) opts.exclude.add(s);
    } else if (arg === "--settle" && i + 1 < argv.length) {
      opts.settleSec = Math.max(0, Number(argv[++i]) || 3);
    } else if (arg === "--poll" && i + 1 < argv.length) {
      opts.pollSec = Math.max(1, Number(argv[++i]) || 2);
    } else if (arg === "--timeout" && i + 1 < argv.length) {
      opts.timeoutMin = Math.max(0, Number(argv[++i]) || 0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: agy-drain-restart [options]",
      "       pi-drain-reload [options]",
      "       pi-drain-restart [options]",
      "       agent-drain-reload [options]",
      "       agent-drain-restart [options]",
      "",
      "Snapshot currently running Herdr `agy` and/or `pi` panes, wait until each one is",
      "idle with an empty prompt, and safely reload or restart it:",
      "  - agy panes: SIGTERM back to pane shell and relaunch with exact resume command",
      "    (auto-restarts timer/cron-only idle panes and sends \"there was a restart\")",
      "  - pi panes:  in-place `/reload` (handles pi-vim NORMAL -> INSERT automatically),",
      "    or SIGTERM + resume with `--restart-pi` / `--pi-mode restart`",
      "",
      "Options:",
      "  --with-pi, --all     Drain both `agy` and `pi` panes together",
      "  --pi, --pi-only      Drain only `pi` panes",
      "  --agents <list>      Explicit agent filter: agy, pi, or all (default: agy)",
      "  --pi-mode <mode>     Pi action: reload (default) or restart",
      "  --restart-pi         Shorthand for --pi-mode restart (for Pi CLI upgrades)",
      "  --switch <query>     Run `agy-auth switch <query> --target=cli` before draining",
      "  --dry-run, -n        Show snapshotted panes, states, and actions without acting",
      "  --only <t1,t2>       Only drain the listed Herdr terminal addresses",
      "  --exclude <t1,t2>    Skip the listed Herdr terminal addresses",
      "  --settle <sec>       Consecutive idle seconds required before action (default: 3)",
      "  --poll <sec>         Poll interval in seconds (default: 2)",
      "  --timeout <min>      Optional timeout in minutes (default: 0 = wait until all finish)",
      "  --watch / --no-watch Force live watch screen on/off (default: on when stdout is a TTY)",
      "  -h, --help           Show this help",
      "",
    ].join("\n"),
  );
}

async function hcLs(env) {
  const res = await runCommand("hc", ["ls", "--json"], getHcEnv(env));
  if (!res.ok) throw new Error(`hc ls failed: ${res.stderr || res.stdout}`);
  const parsed = JSON.parse(res.stdout);
  return Array.isArray(parsed?.terminals) ? parsed.terminals : [];
}

async function hcGet(addr, env) {
  const res = await runCommand("hc", ["get", addr, "--json"], getHcEnv(env), 5_000);
  if (!res.ok) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

async function hcRead(addr, lines, env) {
  const res = await runCommand("hc", ["read", addr, "--lines", String(lines)], getHcEnv(env), 5_000);
  return res.ok ? res.stdout : null;
}

async function checkIntercomIdle(fgPid, env) {
  try {
    const sock = getIpcSocketPath(fgPid, env);
    if (!fs.existsSync(sock)) return { ok: true, confirmedIdle: false, reason: "no_ipc" };
    const snap = await sendIpcRequest(sock, { op: "status" }, 500);
    if (snap?.status === "thinking") return { ok: false, confirmedIdle: false, reason: "intercom_thinking" };
    if ((snap?.unreadCount ?? 0) > 0) return { ok: false, confirmedIdle: false, reason: `intercom_unread(${snap.unreadCount})` };
    return { ok: true, confirmedIdle: snap?.status === "idle", reason: "intercom_idle" };
  } catch {
    return { ok: true, confirmedIdle: false, reason: "ipc_unreachable" };
  }
}

async function snapshotTargets(opts, env) {
  const terminals = await hcLs(env);
  const candidates = terminals.filter((t) => {
    if (t.state !== "live") return false;
    const isAgy = t.agent === "antigravity";
    const isPi = t.agent === "pi";
    if (!((isAgy && opts.agents.has("agy")) || (isPi && opts.agents.has("pi")))) return false;
    if (opts.only && !opts.only.has(t.address)) return false;
    if (opts.exclude.has(t.address)) return false;
    return true;
  });

  const targets = [];
  for (const t of candidates) {
    const info = await hcGet(t.address, env);
    if (!info || info.state !== "live") continue;

    const agentKind = t.agent === "pi" ? "pi" : "agy";
    const rootPid = info.pid;
    const fgPid = info.foreground?.pid;
    const fgName = info.foreground?.name;
    const base = {
      addr: t.address,
      agent: agentKind,
      action: agentKind === "pi" ? opts.piMode : "restart",
      where: info.labels?.where || t.where || "",
      initialFgPid: fgPid || null,
      rootPid: rootPid || null,
      status: info.status?.state ?? null,
      alias: null,
      command: null,
      state: "pending",
      detail: "queued",
      lastLoggedDetail: "",
      waitStartedAt: Date.now(),
      idleSince: null,
      newFgPid: null,
    };

    if (agentKind === "agy") {
      if (fgName !== "agy" || !fgPid || fgPid === rootPid) {
        base.state = "skipped";
        base.detail = fgPid === rootPid ? "no_parent_shell" : `fg_is_${fgName || "unknown"}`;
        targets.push(base);
        continue;
      }

      const resolved = resolveAgyRestartCommand({ terminalId: t.address, fgPid, env });
      if (!resolved) {
        base.state = "skipped";
        base.detail = "cannot_build_resume_cmd";
        targets.push(base);
        continue;
      }

      base.alias = resolved.alias;
      base.command = resolved.command;
      targets.push(base);
      continue;
    }

    // Pi target
    if (fgName !== "pi" || !fgPid) {
      base.state = "skipped";
      base.detail = `fg_is_${fgName || "unknown"}`;
      targets.push(base);
      continue;
    }

    const piResolved = resolvePiRestartCommand({ terminalId: t.address, fgPid, env });
    let piAlias = piResolved?.alias || null;
    if (!piAlias) {
      const screen = await hcRead(t.address, 10, env);
      piAlias = extractPiFooterAlias(screen) || null;
    }
    base.alias = piAlias;

    if (opts.piMode === "restart") {
      if (fgPid === rootPid) {
        base.state = "skipped";
        base.detail = "no_parent_shell";
        targets.push(base);
        continue;
      }
      if (!piResolved?.command) {
        base.state = "skipped";
        base.detail = "cannot_build_pi_resume_cmd";
        targets.push(base);
        continue;
      }
      base.command = piResolved.command;
    } else {
      base.command = "/reload";
    }
    targets.push(base);
  }
  return targets;
}

export function classifyPaneReadiness({ hcStatus, intercom, screen }) {
  if (!intercom.ok) {
    return { ready: false, detail: `waiting(${intercom.reason})` };
  }

  const screenCheck = evaluateScreenSafety(screen);
  if (!screenCheck.safe) {
    if (!SAFE_IDLE_STATES.has(hcStatus)) {
      return { ready: false, detail: `waiting(${hcStatus})` };
    }
    return { ready: false, detail: `waiting(${screenCheck.reason})` };
  }

  const bg = inspectBackgroundTasks(screen);
  if (bg.kind === "bg_tasks") {
    return { ready: false, detail: `waiting(bg_tasks:${bg.taskCount})` };
  }

  if (bg.kind === "timer_only") {
    if (!SAFE_IDLE_STATES.has(hcStatus) && !intercom.confirmedIdle) {
      return { ready: false, detail: `waiting(${hcStatus})` };
    }
    return {
      ready: true,
      detail: `ready(timer_only:${bg.tasks.join(", ")})`,
      hadTimers: true,
      timerSummary: bg.tasks.join(", "),
    };
  }

  if (!SAFE_IDLE_STATES.has(hcStatus) && !intercom.confirmedIdle) {
    return { ready: false, detail: `waiting(${hcStatus})` };
  }

  return { ready: true, detail: "ready", hadTimers: false };
}

export function classifyPiPaneReadiness({ hcStatus, screen }) {
  if (!SAFE_IDLE_STATES.has(hcStatus)) {
    return { ready: false, detail: `waiting(${hcStatus})` };
  }
  const screenCheck = evaluatePiScreenSafety(screen);
  if (!screenCheck.safe) {
    return { ready: false, detail: `waiting(${screenCheck.reason})` };
  }
  return {
    ready: true,
    detail: screenCheck.vimMode === "NORMAL" ? "ready(vim:NORMAL)" : "ready",
    vimMode: screenCheck.vimMode,
  };
}

async function checkPaneReady(target, env) {
  const info = await hcGet(target.addr, env);
  if (!info || info.state !== "live") {
    return { terminalDone: true, state: "done", detail: "pane_closed" };
  }

  const fgPid = info.foreground?.pid;
  const fgName = info.foreground?.name;
  target.status = info.status?.state ?? null;

  const expectedFg = target.agent === "pi" ? "pi" : "agy";
  if (fgPid !== target.initialFgPid) {
    target.newFgPid = fgName === expectedFg ? fgPid : null;
    return {
      terminalDone: true,
      state: "done",
      detail: fgName === expectedFg ? `already_restarted(pid=${fgPid})` : `exited_to_${fgName || "shell"}`,
    };
  }

  if (target.agent === "pi") {
    const screen = await hcRead(target.addr, SCREEN_READ_LINES, env);
    return classifyPiPaneReadiness({ hcStatus: target.status, screen });
  }

  const intercom = await checkIntercomIdle(target.initialFgPid, env);
  if (!intercom.ok) {
    return { ready: false, detail: `waiting(${intercom.reason})` };
  }

  const screen = await hcRead(target.addr, SCREEN_READ_LINES, env);
  return classifyPaneReadiness({ hcStatus: target.status, intercom, screen });
}

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
  }
  return `${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
}

export function formatWatchView({
  targets,
  startedAt,
  now = Date.now(),
  settleSec = 3,
  recentEvents = [],
  outcome = null,
}) {
  const remaining = targets.filter((t) => t.state === "pending" || t.state === "restarting");
  const restarted = targets.filter((t) => t.state === "restarted").length;
  const done = targets.filter((t) => t.state === "done").length;
  const skipped = targets.filter((t) => t.state === "skipped").length;
  const failed = targets.filter((t) => t.state === "failed").length;
  const completed = targets.length - remaining.length;

  const statusTag = outcome ? `finished (${outcome})` : "watching (Ctrl+C to stop)";
  const lines = [
    `agy-drain-restart | ${completed}/${targets.length} done (${restarted} restarted, ${done} exited, ${skipped} skipped, ${failed} failed) | ${remaining.length} remaining | elapsed ${formatDuration(now - startedAt)} | ${statusTag}`,
    "",
  ];

  if (remaining.length > 0) {
    lines.push(`Not completed (${remaining.length}):`);
    const paneWidth = Math.max(12, ...remaining.map((t) => paneTag(t).length));
    const waitWidth = 9;
    const statusWidth = Math.max(18, ...remaining.map((t) => {
      if (t.state === "restarting") return "restarting...".length;
      if (t.idleSince) return `settling(${Math.min(settleSec, Math.floor((now - t.idleSince) / 1000))}/${settleSec}s)`.length;
      return (t.detail || "queued").length;
    }));
    lines.push(
      `  ${"PANE".padEnd(paneWidth)}  ${"WAITING".padEnd(waitWidth)}  ${"STATUS".padEnd(statusWidth)}  WHERE`,
    );
    lines.push(
      `  ${"-".repeat(paneWidth)}  ${"-".repeat(waitWidth)}  ${"-".repeat(statusWidth)}  -----`,
    );
    for (const t of remaining) {
      const waitText = formatDuration(now - (t.waitStartedAt ?? startedAt));
      const detailText =
        t.state === "restarting"
          ? "restarting..."
          : t.idleSince
            ? `settling(${Math.min(settleSec, Math.floor((now - t.idleSince) / 1000))}/${settleSec}s)`
            : t.detail || "queued";
      lines.push(
        `  ${paneTag(t).padEnd(paneWidth)}  ${waitText.padEnd(waitWidth)}  ${detailText.padEnd(statusWidth)}  ${t.where || "-"}`,
      );
    }
  } else {
    lines.push("Not completed (0): all snapshotted panes handled.");
  }

  if (failed > 0) {
    lines.push("");
    lines.push(`Failed (${failed}):`);
    for (const t of targets.filter((item) => item.state === "failed")) {
      lines.push(`  - ${paneTag(t)}: ${t.detail}${t.where ? ` (${t.where})` : ""}`);
    }
  }

  if (recentEvents.length > 0) {
    lines.push("");
    lines.push("Recent events:");
    for (const ev of recentEvents.slice(-8)) {
      lines.push(`  ${ev}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

let watchRenderer = null;
const recentEvents = [];

function logLine(msg) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const entry = `[${hh}:${mm}:${ss}] ${msg}`;
  recentEvents.push(entry);
  if (recentEvents.length > 40) recentEvents.shift();
  if (watchRenderer) {
    watchRenderer();
  } else {
    process.stdout.write(`${entry}\n`);
  }
}

function paneTag(t) {
  return t.alias ? `${t.addr} (${t.alias})` : t.addr;
}

async function notifyRestartedTimerPane(addr, env, message = TIMER_RESTART_NOTICE) {
  const hcEnv = getHcEnv(env, { stripTerminalId: true });
  const readyDeadline = Date.now() + 25_000;
  let promptReady = false;
  while (Date.now() < readyDeadline) {
    await sleep(500);
    const screen = await hcRead(addr, SCREEN_READ_LINES, env);
    if (evaluateScreenSafety(screen).safe) {
      promptReady = true;
      break;
    }
  }
  if (!promptReady) {
    return { notified: false, reason: "boot_prompt_timeout" };
  }

  const sendRes = await runCommand("hc", ["send", "--json", addr, message], hcEnv, 15_000);
  if (!sendRes.ok) {
    return { notified: false, reason: `hc_send_failed(${sendRes.stderr || sendRes.stdout})` };
  }

  let parsed = null;
  try {
    parsed = sendRes.stdout ? JSON.parse(sendRes.stdout) : null;
  } catch {
    // non-JSON fallback
  }

  if (parsed && parsed.started === false && isAgyVimModeEnabled(env)) {
    const after = await hcRead(addr, SCREEN_READ_LINES, env);
    if (extractPromptBoxText(after) === message) {
      const keyRes = await runCommand("hc", ["keys", addr, "ctrl+s"], hcEnv, 5_000);
      if (keyRes.ok) return { notified: true, submittedVia: "ctrl+s" };
    }
    return { notified: false, reason: `hc_send_not_started(${parsed.status ?? "unknown"})` };
  }

  return { notified: true };
}

async function reloadPiPane(target, env) {
  const preCheck = await checkPaneReady(target, env);
  if (preCheck.terminalDone) {
    target.state = preCheck.state;
    target.detail = preCheck.detail;
    logLine(`[${paneTag(target)}] ${target.detail}`);
    return;
  }
  if (!preCheck.ready) {
    target.idleSince = null;
    target.detail = preCheck.detail;
    return;
  }

  target.state = "restarting";
  logLine(`[${paneTag(target)}] pi idle -> sending /reload${preCheck.vimMode === "NORMAL" ? " (vim NORMAL -> INSERT)" : ""}`);

  const hcEnv = getHcEnv(env, { stripTerminalId: true });
  if (preCheck.vimMode === "NORMAL") {
    const keyRes = await runCommand("hc", ["keys", target.addr, "i"], hcEnv, 5_000);
    if (!keyRes.ok) {
      target.state = "failed";
      target.detail = `vim_insert_failed(${keyRes.stderr || keyRes.stdout})`;
      logLine(`[${paneTag(target)}] ERROR: ${target.detail}`);
      return;
    }
    await sleep(150);
    const afterInsert = await hcRead(target.addr, SCREEN_READ_LINES, env);
    const recheck = evaluatePiScreenSafety(afterInsert);
    if (!recheck.safe || recheck.vimMode === "NORMAL") {
      target.state = "pending";
      target.idleSince = null;
      target.detail = `waiting(${recheck.safe ? "vim_still_normal" : recheck.reason})`;
      return;
    }
  }

  const sendRes = await runCommand("hc", ["send", "--json", target.addr, "/reload"], hcEnv, 15_000);
  if (!sendRes.ok) {
    target.state = "failed";
    target.detail = `hc_send_failed(${sendRes.stderr || sendRes.stdout})`;
    logLine(`[${paneTag(target)}] ERROR: ${target.detail}`);
    return;
  }

  // Wait up to 8s for Pi to print its reload confirmation.
  const confirmDeadline = Date.now() + 8_000;
  let confirmed = false;
  while (Date.now() < confirmDeadline) {
    await sleep(350);
    const screen = await hcRead(target.addr, SCREEN_READ_LINES, env);
    if (screen && /Reloaded\s+keybindings|Reloaded\s+extensions|Reloaded\b/i.test(screen)) {
      confirmed = true;
      break;
    }
  }

  target.state = "restarted";
  target.detail = confirmed ? "reloaded" : "reload_sent";
  logLine(`[${paneTag(target)}] OK -> pi ${target.detail}`);
}

async function restartPane(target, env) {
  if (target.agent === "pi" && target.action === "reload") {
    return reloadPiPane(target, env);
  }

  const expectedFg = target.agent === "pi" ? "pi" : "agy";
  // Refresh resume command right before stopping in case conversation/alias changed while waiting.
  const latest =
    target.agent === "pi"
      ? resolvePiRestartCommand({ terminalId: target.addr, fgPid: target.initialFgPid, env })
      : resolveAgyRestartCommand({ terminalId: target.addr, fgPid: target.initialFgPid, env });
  if (latest?.command) {
    target.command = latest.command;
    if (latest.alias) target.alias = latest.alias;
  }

  // Final race check right before SIGTERM.
  const preCheck = await checkPaneReady(target, env);
  if (preCheck.terminalDone) {
    target.state = preCheck.state;
    target.detail = preCheck.detail;
    logLine(`[${paneTag(target)}] ${target.detail}`);
    return;
  }
  if (!preCheck.ready) {
    target.idleSince = null;
    target.detail = preCheck.detail;
    return;
  }

  const hadTimers = Boolean(preCheck.hadTimers);
  const timerSummary = preCheck.timerSummary || "";
  target.state = "restarting";
  logLine(
    `[${paneTag(target)}] ${hadTimers ? `timer_only(${timerSummary})` : "idle"} -> SIGTERM pid=${target.initialFgPid}, relaunch: ${target.command}`,
  );

  try {
    process.kill(target.initialFgPid, "SIGTERM");
  } catch (err) {
    if (err?.code !== "ESRCH") {
      target.state = "failed";
      target.detail = `sigterm_error(${err.code || err.message})`;
      logLine(`[${paneTag(target)}] ERROR: ${target.detail}`);
      return;
    }
  }

  // Wait up to 10s for agy to exit cleanly back to the pane's parent shell.
  const exitDeadline = Date.now() + 10_000;
  let backToShell = false;
  while (Date.now() < exitDeadline) {
    await sleep(250);
    const info = await hcGet(target.addr, env);
    if (!info || info.state !== "live") {
      target.state = "failed";
      target.detail = "pane_closed_during_restart";
      logLine(`[${paneTag(target)}] ERROR: ${target.detail}`);
      return;
    }
    if (info.foreground?.pid === target.rootPid) {
      backToShell = true;
      break;
    }
  }

  if (!backToShell) {
    target.state = "failed";
    target.detail = "sigterm_timeout_still_running";
    logLine(`[${paneTag(target)}] WARN: agy pid=${target.initialFgPid} did not exit within 10s; left untouched`);
    return;
  }

  // Give fish a brief moment to draw its prompt (and clear same-boot herdr-resume state).
  await sleep(450);

  // Send the exact resume command to the pane's shell without HC_TERMINAL_ID wrapper tags.
  const sendRes = await runCommand(
    "hc",
    ["send", target.addr, target.command],
    getHcEnv(env, { stripTerminalId: true }),
    15_000,
  );
  if (!sendRes.ok) {
    target.state = "failed";
    target.detail = `hc_send_failed(${sendRes.stderr || sendRes.stdout})`;
    logLine(`[${paneTag(target)}] ERROR: ${target.detail}`);
    return;
  }

  // Confirm new process came up in the pane.
  const startDeadline = Date.now() + 8_000;
  let newPid = null;
  while (Date.now() < startDeadline) {
    await sleep(300);
    const info = await hcGet(target.addr, env);
    if (info?.foreground?.name === expectedFg && info.foreground.pid !== target.initialFgPid) {
      newPid = info.foreground.pid;
      target.newFgPid = newPid;
      break;
    }
  }

  if (hadTimers && target.agent === "agy") {
    const notifyRes = await notifyRestartedTimerPane(target.addr, env);
    target.state = "restarted";
    target.detail = newPid
      ? `restarted(pid=${newPid}, ${notifyRes.notified ? "notified" : `notify:${notifyRes.reason}`})`
      : `relaunch_sent(${notifyRes.notified ? "notified" : `notify:${notifyRes.reason}`})`;
    logLine(
      `[${paneTag(target)}] OK -> ${newPid ? `new ${expectedFg} pid=${newPid}` : "relaunch sent"}; ${notifyRes.notified ? `sent "${TIMER_RESTART_NOTICE}"` : `notice skipped (${notifyRes.reason})`}`,
    );
    return;
  }

  if (newPid) {
    target.state = "restarted";
    target.detail = `restarted(pid=${newPid})`;
    logLine(`[${paneTag(target)}] OK -> new ${expectedFg} pid=${newPid}`);
    return;
  }

  target.state = "restarted";
  target.detail = "relaunch_sent_unconfirmed";
  logLine(`[${paneTag(target)}] relaunch sent (still booting)`);
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const env = process.env;

  if (opts.switchQuery && !opts.dryRun) {
    logLine(`Switching CLI account: agy-auth switch ${shellQuoteArg(opts.switchQuery)} --target=cli`);
    const sw = await runCommand("agy-auth", ["switch", opts.switchQuery, "--target=cli"], env, 30_000);
    if (!sw.ok) {
      throw new Error(`agy-auth switch failed: ${sw.stderr || sw.stdout}`);
    }
    if (sw.stdout) logLine(`agy-auth: ${sw.stdout.split("\n")[0]}`);
  }

  const agentLabel = [...opts.agents].sort().join("+");
  const targets = await snapshotTargets(opts, env);
  if (targets.length === 0) {
    logLine(`No live ${agentLabel} panes matched.`);
    return;
  }

  if (opts.dryRun) {
    if (opts.switchQuery) {
      process.stdout.write(`Would run: agy-auth switch ${shellQuoteArg(opts.switchQuery)} --target=cli\n`);
    }
    process.stdout.write(`Dry-run snapshot (${targets.length} live ${agentLabel} panes):\n`);
    for (const t of targets) {
      const check = t.state === "pending" ? await checkPaneReady(t, env) : { detail: t.detail };
      process.stdout.write(
        `- ${paneTag(t).padEnd(24)} | ${t.agent.padEnd(3)} | ${(t.status || "silent").padEnd(8)} | ${(check.detail || t.detail).padEnd(36)} | ${t.command || "(skip)"}\n`,
      );
    }
    return;
  }

  let stopRequested = false;
  const onSignal = () => {
    if (!stopRequested) {
      stopRequested = true;
      logLine("Interrupted — stopping after current step.");
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const startedAt = Date.now();
  const deadline = opts.timeoutMin > 0 ? startedAt + opts.timeoutMin * 60_000 : Infinity;
  const settleMs = opts.settleSec * 1_000;
  const pendingCount = () => targets.filter((t) => t.state === "pending").length;
  const useWatch = opts.watch !== null ? opts.watch : Boolean(process.stdout.isTTY);

  const renderWatch = (outcome = null) => {
    if (!useWatch) return;
    process.stdout.write(
      `\x1b[2J\x1b[H${formatWatchView({
        targets,
        startedAt,
        now: Date.now(),
        settleSec: opts.settleSec,
        recentEvents,
        outcome,
      })}`,
    );
  };

  let watchTimer = null;
  if (useWatch) {
    watchRenderer = () => renderWatch();
    watchTimer = setInterval(() => renderWatch(), 1_000);
    watchTimer.unref?.();
  }

  logLine(`Snapshotted ${targets.length} agy panes (${pendingCount()} pending, settle=${opts.settleSec}s). Press Ctrl+C to cancel.`);
  for (const t of targets) {
    if (t.state === "skipped") {
      logLine(`[${paneTag(t)}] skipped (${t.detail})`);
    }
  }
  renderWatch();

  try {
    while (!stopRequested && pendingCount() > 0 && Date.now() < deadline) {
      for (const target of targets) {
        if (stopRequested) break;
        if (target.state !== "pending") continue;

        const check = await checkPaneReady(target, env);
        if (check.terminalDone) {
          target.state = check.state;
          target.detail = check.detail;
          logLine(`[${paneTag(target)}] ${target.detail} (${pendingCount()} remaining)`);
          continue;
        }

        if (!check.ready) {
          target.idleSince = null;
          target.detail = check.detail;
          if (target.lastLoggedDetail !== check.detail) {
            target.lastLoggedDetail = check.detail;
            logLine(`[${paneTag(target)}] ${check.detail}`);
          }
          continue;
        }

        const now = Date.now();
        if (!target.idleSince) {
          target.idleSince = now;
          target.detail = `settling(0/${opts.settleSec}s)`;
          renderWatch();
          continue;
        }

        if (now - target.idleSince < settleMs) {
          renderWatch();
          continue;
        }

        await restartPane(target, env);
        if (target.state !== "pending") {
          logLine(`Progress: ${targets.length - pendingCount()}/${targets.length} done (${pendingCount()} remaining)`);
        }
      }

      if (!stopRequested && pendingCount() > 0) {
        renderWatch();
        await sleep(opts.pollSec * 1_000);
      }
    }
  } finally {
    if (watchTimer) clearInterval(watchTimer);
    watchRenderer = null;
  }

  const outcome = stopRequested ? "cancelled" : pendingCount() > 0 ? "timeout" : "all_done";
  const restarted = targets.filter((t) => t.state === "restarted").length;
  const done = targets.filter((t) => t.state === "done").length;
  const skipped = targets.filter((t) => t.state === "skipped").length;
  const failed = targets.filter((t) => t.state === "failed").length;
  if (useWatch) {
    renderWatch(outcome);
  } else {
    logLine(`Finished (${outcome}): ${restarted} restarted, ${done} already done, ${skipped} skipped, ${failed} failed, ${pendingCount()} pending.`);
  }
  if (failed > 0 || pendingCount() > 0) {
    process.exitCode = 1;
  }
}

function isDirectInvocation() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  main().catch((err) => {
    process.stderr.write(`agy-drain-restart error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
