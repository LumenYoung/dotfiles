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

const SAFE_IDLE_STATES = new Set([null, undefined, "idle", "done", "error"]);
const TUI_MODAL_RE = /\b(?:esc\s+(?:Cancel|back|close)|enter\s+(?:View|Select|Confirm))\b|↑\/↓\s+(?:Navigate|scroll)/i;
const PROMPT_DIVIDER_RE = /^\s*─{10,}\s*$/;
const EMPTY_PROMPT_PLACEHOLDER_RE =
  /^(?:(?:Auto mode|Plan mode|Accept edits|Default mode):|(?:Ask anything|Type (?:a|your) message|Send a message|Enter a prompt)\b|.*\(shift\+tab to cycle\)\s*$)/i;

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

export function extractPromptBoxText(screenText) {
  if (typeof screenText !== "string" || !screenText) return null;
  const lines = screenText.split(/\r?\n/);
  const dividerIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (PROMPT_DIVIDER_RE.test(lines[i])) dividerIndices.push(i);
  }
  if (dividerIndices.length < 2) return null;
  const start = dividerIndices[dividerIndices.length - 2] + 1;
  const end = dividerIndices[dividerIndices.length - 1];
  const promptLines = lines.slice(start, end);
  if (promptLines.length === 0) return null;
  return promptLines
    .map((line, idx) => (idx === 0 ? line.replace(/^\s*[>›❯]\s*/, "") : line))
    .join("\n")
    .trim();
}

export function evaluateScreenSafety(screenText) {
  if (typeof screenText !== "string" || !screenText) {
    return { safe: false, reason: "empty_screen" };
  }
  if (TUI_MODAL_RE.test(screenText)) {
    return { safe: false, reason: "tui_modal_open" };
  }
  const promptText = extractPromptBoxText(screenText);
  if (promptText === null) {
    return { safe: false, reason: "prompt_not_visible" };
  }
  if (promptText.length > 0 && !EMPTY_PROMPT_PLACEHOLDER_RE.test(promptText)) {
    return { safe: false, reason: "user_draft_present" };
  }
  return { safe: true, reason: "idle_empty_prompt" };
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

export function parseCliArgs(argv) {
  const opts = {
    dryRun: false,
    help: false,
    switchQuery: null,
    only: null,
    exclude: new Set(),
    settleSec: 3,
    pollSec: 2,
    timeoutMin: 0, // 0 = wait until every snapshotted pane finishes (or Ctrl+C)
    watch: null, // null = auto (live watch when stdout is a TTY)
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") opts.help = true;
    else if (arg === "--dry-run" || arg === "-n") opts.dryRun = true;
    else if (arg === "--watch") opts.watch = true;
    else if (arg === "--no-watch") opts.watch = false;
    else if (arg === "--switch" && i + 1 < argv.length) opts.switchQuery = argv[++i];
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
      "",
      "Snapshot all currently running Herdr `agy` panes, wait until each one finishes",
      "its active turn/tasks and has an empty prompt, cleanly exit `agy` (SIGTERM) back",
      "to its pane shell, and relaunch it with its exact resume command (preserving",
      "`--agent supervisor` and other launch flags). Exits automatically once every",
      "snapshotted pane has been restarted (or Ctrl+C).",
      "",
      "Options:",
      "  --switch <query>     Run `agy-auth switch <query> --target=cli` before draining",
      "  --dry-run, -n        Show snapshotted panes, states, and resume commands without acting",
      "  --only <t1,t2>       Only drain the listed Herdr terminal addresses",
      "  --exclude <t1,t2>    Skip the listed Herdr terminal addresses",
      "  --settle <sec>       Consecutive idle seconds required before restart (default: 3)",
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
  const res = await runCommand("hc", ["read", addr, "--lines", String(lines)], getHcEnv(env), 3_000);
  return res.ok ? res.stdout : null;
}

async function checkIntercomIdle(fgPid, env) {
  try {
    const sock = getIpcSocketPath(fgPid, env);
    if (!fs.existsSync(sock)) return { ok: true, reason: "no_ipc" };
    const snap = await sendIpcRequest(sock, { op: "status" }, 500);
    if (snap?.status === "thinking") return { ok: false, reason: "intercom_thinking" };
    if ((snap?.unreadCount ?? 0) > 0) return { ok: false, reason: `intercom_unread(${snap.unreadCount})` };
    if ((snap?.pendingAskCount ?? 0) > 0) return { ok: false, reason: `intercom_pending_ask(${snap.pendingAskCount})` };
    return { ok: true, reason: "intercom_idle" };
  } catch {
    return { ok: true, reason: "ipc_unreachable" };
  }
}

async function snapshotTargets(opts, env) {
  const terminals = await hcLs(env);
  const candidates = terminals.filter((t) => {
    if (t.state !== "live" || t.agent !== "antigravity") return false;
    if (opts.only && !opts.only.has(t.address)) return false;
    if (opts.exclude.has(t.address)) return false;
    return true;
  });

  const targets = [];
  for (const t of candidates) {
    const info = await hcGet(t.address, env);
    if (!info || info.state !== "live") continue;

    const rootPid = info.pid;
    const fgPid = info.foreground?.pid;
    const fgName = info.foreground?.name;
    const base = {
      addr: t.address,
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
  }
  return targets;
}

async function checkPaneReady(target, env) {
  const info = await hcGet(target.addr, env);
  if (!info || info.state !== "live") {
    return { terminalDone: true, state: "done", detail: "pane_closed" };
  }

  const fgPid = info.foreground?.pid;
  const fgName = info.foreground?.name;
  target.status = info.status?.state ?? null;

  if (fgPid !== target.initialFgPid) {
    target.newFgPid = fgName === "agy" ? fgPid : null;
    return {
      terminalDone: true,
      state: "done",
      detail: fgName === "agy" ? `already_restarted(pid=${fgPid})` : `exited_to_${fgName || "shell"}`,
    };
  }

  if (!SAFE_IDLE_STATES.has(target.status)) {
    return { ready: false, detail: `waiting(${target.status})` };
  }

  const intercom = await checkIntercomIdle(target.initialFgPid, env);
  if (!intercom.ok) {
    return { ready: false, detail: `waiting(${intercom.reason})` };
  }

  const screen = await hcRead(target.addr, 12, env);
  const screenCheck = evaluateScreenSafety(screen);
  if (!screenCheck.safe) {
    return { ready: false, detail: `waiting(${screenCheck.reason})` };
  }

  return { ready: true, detail: "ready" };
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

async function restartPane(target, env) {
  // Refresh resume command right before stopping in case conversation/alias changed while waiting.
  const latest = resolveAgyRestartCommand({ terminalId: target.addr, fgPid: target.initialFgPid, env });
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

  target.state = "restarting";
  logLine(`[${paneTag(target)}] idle -> SIGTERM pid=${target.initialFgPid}, relaunch: ${target.command}`);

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

  // Confirm new agy process came up in the pane.
  const startDeadline = Date.now() + 8_000;
  while (Date.now() < startDeadline) {
    await sleep(300);
    const info = await hcGet(target.addr, env);
    if (info?.foreground?.name === "agy" && info.foreground.pid !== target.initialFgPid) {
      target.state = "restarted";
      target.newFgPid = info.foreground.pid;
      target.detail = `restarted(pid=${info.foreground.pid})`;
      logLine(`[${paneTag(target)}] OK -> new agy pid=${info.foreground.pid}`);
      return;
    }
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

  const targets = await snapshotTargets(opts, env);
  if (targets.length === 0) {
    logLine("No live agy panes matched.");
    return;
  }

  if (opts.dryRun) {
    if (opts.switchQuery) {
      process.stdout.write(`Would run: agy-auth switch ${shellQuoteArg(opts.switchQuery)} --target=cli\n`);
    }
    process.stdout.write(`Dry-run snapshot (${targets.length} live agy panes):\n`);
    for (const t of targets) {
      const check = t.state === "pending" ? await checkPaneReady(t, env) : { detail: t.detail };
      process.stdout.write(
        `- ${paneTag(t).padEnd(24)} | ${(t.status || "silent").padEnd(8)} | ${(check.detail || t.detail).padEnd(24)} | ${t.command || "(skip)"}\n`,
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
