import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WAKE_PROMPT } from "./state.mjs";

const SAFE_WAKE_STATES = new Set([null, "idle", "done", "error"]);
const TUI_MODAL_RE = /\b(?:esc\s+(?:Cancel|back|close)|enter\s+(?:View|Select|Confirm))\b|↑\/↓\s+(?:Navigate|scroll)/i;
const PROMPT_DIVIDER_RE = /^\s*─{10,}\s*$/;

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

/**
 * Inspect the bottom terminal lines rendered by `agy` and check whether the
 * active prompt box (between the last two horizontal dividers) contains ONLY
 * an unsubmitted WAKE_PROMPT — never a modal and never a user's own draft.
 */
export function hasUnsubmittedWakePrompt(screenText, wakePrompt = WAKE_PROMPT) {
  if (typeof screenText !== "string" || !screenText) return false;
  if (TUI_MODAL_RE.test(screenText)) return false;
  const lines = screenText.split(/\r?\n/);
  const dividerIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (PROMPT_DIVIDER_RE.test(lines[i])) dividerIndices.push(i);
  }
  if (dividerIndices.length < 2) return false;
  const start = dividerIndices[dividerIndices.length - 2] + 1;
  const end = dividerIndices[dividerIndices.length - 1];
  const promptLines = lines.slice(start, end);
  if (promptLines.length === 0) return false;
  const promptText = promptLines
    .map((line, idx) => (idx === 0 ? line.replace(/^\s*[>›❯]\s*/, "") : line))
    .join("\n")
    .trim();
  return promptText === wakePrompt;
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

async function isTuiModalOpen(terminalId, hcEnv) {
  const readRes = await runHc(["read", terminalId, "--lines", "6"], hcEnv, 3_000);
  if (!readRes.ok || !readRes.stdout) return false;
  return TUI_MODAL_RE.test(readRes.stdout);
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
 *     is open, Herdr status stays `idle` and `hc send` returns exit 0 with
 *     `{"started": false}` while the overlay swallows the keystrokes. We both
 *     pre-check the bottom screen lines for overlay footers and verify
 *     `started !== false` from `hc send --json`.
 */
export async function triggerHerdrIdleWake(env = process.env, { trustRuntimeIdle = false } = {}) {
  const mode = (env.AGY_INTERCOM_IDLE_WAKE ?? "herdr").trim().toLowerCase();
  if (mode === "off" || mode === "false" || mode === "0") {
    return { triggered: false, retryable: false, reason: "disabled" };
  }

  const probe = await probeHerdrTerminal(env);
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

  if (probe.app === "antigravity" && (await isTuiModalOpen(probe.terminalId, probe.hcEnv))) {
    return {
      triggered: false,
      retryable: true,
      reason: "tui_modal_open",
    };
  }

  const sendRes = await runHc(["send", "--json", probe.terminalId, WAKE_PROMPT], probe.hcEnv, 15_000);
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
      const readBefore = await runHc(["read", probe.terminalId, "--lines", "12"], probe.hcEnv, 3_000);
      if (readBefore.ok && hasUnsubmittedWakePrompt(readBefore.stdout)) {
        const keyRes = await runHc(["keys", probe.terminalId, "ctrl+s"], probe.hcEnv, 5_000);
        if (keyRes.ok) {
          await new Promise((r) => setTimeout(r, 400));
          const readAfter = await runHc(["read", probe.terminalId, "--lines", "12"], probe.hcEnv, 3_000);
          if (readAfter.ok && !hasUnsubmittedWakePrompt(readAfter.stdout)) {
            return {
              triggered: true,
              retryable: false,
              terminalStatus: termStatus ?? "silent",
              output: sendRes.stdout,
              submittedVia: "ctrl+s",
            };
          }
        }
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
