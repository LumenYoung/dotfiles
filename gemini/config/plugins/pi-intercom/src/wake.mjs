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

/**
 * Trigger an idle Antigravity TUI hosted in Herdr to start a turn and drain
 * the intercom inbox via PreInvocation hook.
 *
 * Antigravity emits OSC 7501 `state=done` (not `state=idle`) after finishing a
 * turn, and `null` (silent) before its first turn. `hc send --if idle` rejects
 * both with exit 10 (`status_mismatch`), so we inspect `hc get --json` first:
 *   - skip (retryable) when the terminal is `working` or `blocked`
 *   - call `hc send` (without `--if idle` and without `--force`) for
 *     `idle` / `done` / `error` / `null` so Herdr still guards against blocked
 *     dialogs and waits for any unfinished human draft in the input box.
 */
export async function triggerHerdrIdleWake(env = process.env) {
  const mode = (env.AGY_INTERCOM_IDLE_WAKE ?? "herdr").trim().toLowerCase();
  if (mode === "off" || mode === "false" || mode === "0") {
    return { triggered: false, retryable: false, reason: "disabled" };
  }

  const terminalId = env.HC_TERMINAL_ID?.trim();
  const terminalSocket = env.HC_TERMINAL_SOCKET?.trim();
  if (!terminalId || !terminalSocket) {
    return { triggered: false, retryable: false, reason: "no_herdr_env" };
  }

  const hcEnv = { ...env, HC_SOCKET: terminalSocket };

  const infoRes = await runHc(["get", terminalId, "--json"], hcEnv, 5_000);
  if (!infoRes.ok) {
    return {
      triggered: false,
      retryable: true,
      reason: `hc_get_failed: ${infoRes.stderr || infoRes.stdout}`,
    };
  }

  let info;
  try {
    info = JSON.parse(infoRes.stdout);
  } catch (err) {
    return {
      triggered: false,
      retryable: true,
      reason: `hc_get_parse_failed: ${err.message}`,
    };
  }

  if (info?.state !== "live") {
    return {
      triggered: false,
      retryable: false,
      reason: `terminal_not_live:${info?.state ?? "unknown"}`,
    };
  }

  const termStatus = info?.status?.state ?? null;
  if (!SAFE_WAKE_STATES.has(termStatus)) {
    return {
      triggered: false,
      retryable: true,
      reason: `terminal_status:${termStatus}`,
    };
  }

  const sendRes = await runHc(["send", terminalId, WAKE_PROMPT], hcEnv, 15_000);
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
