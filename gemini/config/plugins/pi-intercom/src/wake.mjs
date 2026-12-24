import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WAKE_PROMPT } from "./state.mjs";

const SAFE_WAKE_STATES = new Set([null, "idle", "done", "error"]);
const TUI_MODAL_RE = /\b(?:esc\s+(?:Cancel|back|close)|enter\s+(?:View|Select|Confirm))\b|↑\/↓\s+(?:Navigate|scroll)/i;
const PROMPT_DIVIDER_RE = /^\s*─{10,}\s*$/;
const PROMPT_MARKER_RE = /^\s*[>›❯](?:\s|$)/;
const TASK_COUNT_RE = /\b(\d+)\s+task\(s\)/i;
const RUNNING_TASK_LINE_RE = /^\s*●\s*\[\d{2}:\d{2}:\d{2}\]\s+(.+?)\s+running\s*$/;
const TASK_OVERFLOW_LINE_RE = /^\s*↓\s+\d+\s+more\s*$/;
const TIMER_OR_CRON_DESC_RE = /^(?:\d+(?:\.\d+)?\s*[smhd](?:\s+\d+(?:\.\d+)?\s*[smhd])*\s+timer|cron\b.*)$/i;
const EMPTY_PROMPT_PLACEHOLDER_RE =
  /^(?:(?:Auto mode|Plan mode|Accept edits|Default mode):|(?:Ask anything|Type (?:a|your) message|Send a message|Enter a prompt)\b|.*\(shift\+tab to cycle\)\s*$)/i;

export function isAgyVimModeEnabled(env = process.env) {
  const appDataDir = env.ANTIGRAVITY_APP_DATA_DIR?.trim() || path.join(os.homedir(), ".gemini", "antigravity-cli");
  const settingsPath = path.join(appDataDir, "settings.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf-8"));
    return parsed?.editorMode === "vim";
  } catch {
    return false;
  }
}

function findPromptBoxBounds(lines) {
  const dividerIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (PROMPT_DIVIDER_RE.test(lines[i])) dividerIndices.push(i);
  }
  if (dividerIndices.length < 2) return null;
  const bottomLimit = lines.length - 1;
  for (let d = dividerIndices.length - 1; d >= 1; d--) {
    const start = dividerIndices[d - 1] + 1;
    const end = dividerIndices[d];
    if (bottomLimit - end > 14) break;
    const promptLines = lines.slice(start, end);
    if (promptLines.length === 0) continue;
    if (!PROMPT_MARKER_RE.test(promptLines[0])) continue;
    return { start, end, promptLines, dividerIndices, promptBottomDividerIdx: d };
  }
  return null;
}

export function extractPromptBoxText(screenText) {
  if (typeof screenText !== "string" || !screenText) return null;
  const lines = screenText.split(/\r?\n/);
  const bounds = findPromptBoxBounds(lines);
  if (!bounds) return null;
  return bounds.promptLines
    .map((line, idx) => (idx === 0 ? line.replace(/^\s*[>›❯]\s*/, "") : line))
    .join("\n")
    .trim();
}

/**
 * Inspect AGY's bottom task banner (below the prompt box) and statusline task count.
 * Fail-closed: returns `timer_only` ONLY when every visible running task matches a
 * schedule timer/cron description, no `↓ N more` overflow line hides additional tasks,
 * and the visible count matches the statusline's `N task(s)` badge when present.
 */
export function inspectBackgroundTasks(screenText) {
  if (typeof screenText !== "string" || !screenText) {
    return { kind: "none", taskCount: 0, tasks: [] };
  }
  const lines = screenText.split(/\r?\n/);
  const bounds = findPromptBoxBounds(lines);
  const tailLines = bounds ? lines.slice(bounds.end + 1) : lines.slice(-12);
  const countMatch = tailLines.join("\n").match(TASK_COUNT_RE);
  const badgeCount = countMatch ? Number(countMatch[1]) : 0;

  let bannerLines = tailLines;
  if (bounds && bounds.promptBottomDividerIdx + 1 < bounds.dividerIndices.length) {
    const nextDivider = bounds.dividerIndices[bounds.promptBottomDividerIdx + 1];
    bannerLines = lines.slice(bounds.end + 1, nextDivider);
  }

  const tasks = [];
  let hasOverflow = false;
  for (const line of bannerLines) {
    if (TASK_OVERFLOW_LINE_RE.test(line)) {
      hasOverflow = true;
      continue;
    }
    const m = line.match(RUNNING_TASK_LINE_RE);
    if (m) tasks.push(m[1].trim());
  }

  if (badgeCount === 0 && tasks.length === 0 && !hasOverflow) {
    return { kind: "none", taskCount: 0, tasks: [] };
  }

  const allTimers =
    !hasOverflow &&
    tasks.length > 0 &&
    (badgeCount === 0 || tasks.length === badgeCount) &&
    tasks.every((desc) => TIMER_OR_CRON_DESC_RE.test(desc));

  if (allTimers) {
    return { kind: "timer_only", taskCount: tasks.length, tasks };
  }

  return {
    kind: "bg_tasks",
    taskCount: Math.max(badgeCount, tasks.length),
    tasks,
  };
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

export function evaluateWakeScreenSafety(screenText, wakePrompt = WAKE_PROMPT) {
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
  if (promptText === wakePrompt) {
    return { safe: false, reason: "unsubmitted_wake_prompt" };
  }
  if (promptText.length > 0 && !EMPTY_PROMPT_PLACEHOLDER_RE.test(promptText)) {
    return { safe: false, reason: "user_draft_present" };
  }
  return { safe: true, reason: "idle_empty_prompt" };
}

/**
 * Inspect the bottom terminal lines rendered by `agy` and check whether the
 * active prompt box (between the last two horizontal dividers) contains ONLY
 * an unsubmitted WAKE_PROMPT — never a modal and never a user's own draft.
 */
export function hasUnsubmittedWakePrompt(screenText, wakePrompt = WAKE_PROMPT) {
  return evaluateWakeScreenSafety(screenText, wakePrompt).reason === "unsubmitted_wake_prompt";
}

function runHc(args, env, timeout) {
  return new Promise((resolve) => {
    execFile(
      "hc",
      args,
      {
        env,
        timeout,
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            code: typeof err.code === "number" ? err.code : null,
            stdout: stdout?.trim() || "",
            stderr: stderr?.trim() || err.message,
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          stdout: stdout?.trim() || "",
          stderr: stderr?.trim() || "",
        });
      },
    );
  });
}

export async function probeHerdrTerminal(env = process.env) {
  const terminalId = env.HC_TERMINAL_ID?.trim();
  const terminalSocket = env.HC_TERMINAL_SOCKET?.trim();
  if (!terminalId || !terminalSocket) {
    return { ok: false, retryable: false, reason: "no_herdr_env" };
  }

  const hcEnv = { ...env, HC_SOCKET: terminalSocket };
  const infoRes = await runHc(["get", terminalId, "--json"], hcEnv, 5_000);
  if (!infoRes.ok) {
    return {
      ok: false,
      retryable: true,
      reason: `hc_get_failed: ${infoRes.stderr || infoRes.stdout}`,
    };
  }

  try {
    const info = JSON.parse(infoRes.stdout);
    return {
      ok: true,
      terminalId,
      hcEnv,
      state: info?.state ?? "unknown",
      terminalStatus: info?.status?.state ?? null,
      app: info?.status?.app ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      retryable: true,
      reason: `hc_get_parse_failed: ${err.message}`,
    };
  }
}

async function trySubmitUnsubmittedWakePrompt(terminalId, hcEnv, termStatus, output, runHcImpl) {
  const keyRes = await runHcImpl(["keys", terminalId, "ctrl+s"], hcEnv, 5_000);
  if (!keyRes.ok) return null;
  await new Promise((r) => setTimeout(r, 400));
  const readAfter = await runHcImpl(["read", terminalId, "--lines", "20"], hcEnv, 3_000);
  if (readAfter.ok && !hasUnsubmittedWakePrompt(readAfter.stdout)) {
    return {
      triggered: true,
      retryable: false,
      terminalStatus: termStatus ?? "silent",
      output,
      submittedVia: "ctrl+s",
    };
  }
  return null;
}

/**
 * Trigger an idle Antigravity TUI hosted in Herdr to start a turn and drain
 * the intercom inbox via PreInvocation hook.
 *
 * Antigravity OSC 7501 & TUI notes:
 *   - After a normal turn, agy emits `state=done` (not `state=idle`), and
 *     `null` (silent) before its first turn.
 *   - While a background timer/task is running (e.g. `1 task(s)`), agy can
 *     keep OSC 7501 `state=working` even when the main turn has finished and
 *     the prompt is idle (confirmed by our Stop hook setting runtime status
 *     to `idle`).
 *   - While an interactive TUI overlay (e.g. `/skills`, `/models`, `/tasks`)
 *     is open, or while the user has an unsent draft in the prompt box, we
 *     must NOT send WAKE_PROMPT (otherwise `.` would be appended to the user's
 *     unfinished text and submitted). We inspect the last 12 lines with
 *     `evaluateWakeScreenSafety` before typing anything.
 */
export async function triggerHerdrIdleWake(
  env = process.env,
  { trustRuntimeIdle = false, probeImpl = probeHerdrTerminal, runHcImpl = runHc } = {},
) {
  const mode = (env.AGY_INTERCOM_IDLE_WAKE ?? "herdr").trim().toLowerCase();
  if (mode === "off" || mode === "false" || mode === "0") {
    return { triggered: false, retryable: false, reason: "disabled" };
  }

  const probe = await probeImpl(env);
  if (!probe.ok) {
    return { triggered: false, retryable: probe.retryable, reason: probe.reason };
  }

  if (probe.state !== "live") {
    return {
      triggered: false,
      retryable: false,
      reason: `terminal_not_live:${probe.state}`,
    };
  }

  const termStatus = probe.terminalStatus;
  if (termStatus === "blocked") {
    return {
      triggered: false,
      retryable: true,
      reason: "terminal_status:blocked",
    };
  }

  if (!SAFE_WAKE_STATES.has(termStatus) && !(trustRuntimeIdle && termStatus === "working")) {
    return {
      triggered: false,
      retryable: true,
      reason: `terminal_status:${termStatus}`,
    };
  }

  if (probe.app === "antigravity") {
    const screenRes = await runHcImpl(["read", probe.terminalId, "--lines", "20"], probe.hcEnv, 3_000);
    if (!screenRes.ok) {
      return {
        triggered: false,
        retryable: true,
        reason: `hc_read_failed(${screenRes.code ?? "err"}): ${screenRes.stderr || screenRes.stdout}`,
      };
    }
    const screenCheck = evaluateWakeScreenSafety(screenRes.stdout);
    if (screenCheck.reason === "unsubmitted_wake_prompt" && isAgyVimModeEnabled(env)) {
      const submitted = await trySubmitUnsubmittedWakePrompt(
        probe.terminalId,
        probe.hcEnv,
        termStatus,
        "resubmitted_existing_wake_prompt",
        runHcImpl,
      );
      if (submitted) return submitted;
    }
    if (!screenCheck.safe) {
      return {
        triggered: false,
        retryable: true,
        reason: screenCheck.reason,
      };
    }
  }

  const sendRes = await runHcImpl(["send", "--json", probe.terminalId, WAKE_PROMPT], probe.hcEnv, 15_000);
  if (!sendRes.ok) {
    return {
      triggered: false,
      retryable: true,
      reason: `hc_send_failed(${sendRes.code ?? "err"}): ${sendRes.stderr || sendRes.stdout}`,
    };
  }

  let parsed = null;
  try {
    parsed = sendRes.stdout ? JSON.parse(sendRes.stdout) : null;
  } catch {
    // non-JSON fallback
  }

  if (parsed && parsed.started === false && probe.app === "antigravity") {
    // In Vim editor mode (when vimInsertFirst is off), `hc send`'s trailing Enter
    // inserts a newline in INSERT mode instead of submitting. If the prompt box
    // holds only the unsubmitted WAKE_PROMPT, submit it via Ctrl+S (which submits
    // in every Vim mode).
    if (isAgyVimModeEnabled(env)) {
      const readBefore = await runHcImpl(["read", probe.terminalId, "--lines", "20"], probe.hcEnv, 3_000);
      if (readBefore.ok && hasUnsubmittedWakePrompt(readBefore.stdout)) {
        const submitted = await trySubmitUnsubmittedWakePrompt(
          probe.terminalId,
          probe.hcEnv,
          termStatus,
          sendRes.stdout,
          runHcImpl,
        );
        if (submitted) return submitted;
      }
    }
    return {
      triggered: false,
      retryable: true,
      reason: `hc_send_not_started(${parsed.status ?? "unknown"})`,
    };
  }

  return {
    triggered: true,
    retryable: false,
    terminalStatus: termStatus ?? "silent",
    output: sendRes.stdout,
  };
}
