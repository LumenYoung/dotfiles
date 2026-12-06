import { execFile } from "node:child_process";
import { WAKE_PROMPT } from "./state.mjs";

const SAFE_WAKE_STATES = new Set([null, "idle", "done", "error"]);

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
    };
  } catch (err) {
    return {
      ok: false,
      retryable: true,
      reason: `hc_get_parse_failed: ${err.message}`,
    };
  }
}

/**
 * Trigger an idle Antigravity TUI hosted in Herdr to start a turn and drain
 * the intercom inbox via PreInvocation hook.
 *
 * Antigravity OSC 7501 notes:
 *   - After a normal turn, agy emits `state=done` (not `state=idle`), and
 *     `null` (silent) before its first turn.
 *   - While a background timer/task is running (e.g. `1 task(s)`), agy can
 *     keep OSC 7501 `state=working` even when the main turn has finished and
 *     the prompt is idle (confirmed by our Stop hook setting runtime status
 *     to `idle`).
 *
 * Therefore:
 *   - NEVER wake on `state=blocked` (permission/question dialog open).
 *   - Allow `idle` / `done` / `error` / `null`, and also allow `working` when
 *     `trustRuntimeIdle` is true (runtime Stop hook already confirmed idle).
 *   - Call `hc send` without `--if idle` and without `--force` so Herdr still
 *     guards against blocked dialogs and waits for any unfinished user draft.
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

  const sendRes = await runHc(["send", probe.terminalId, WAKE_PROMPT], probe.hcEnv, 15_000);
  if (!sendRes.ok) {
    return {
      triggered: false,
      retryable: true,
      reason: `hc_send_failed(${sendRes.code ?? "err"}): ${sendRes.stderr || sendRes.stdout}`,
    };
  }

  return {
    triggered: true,
    retryable: false,
    terminalStatus: termStatus ?? "silent",
    output: sendRes.stdout,
  };
}
