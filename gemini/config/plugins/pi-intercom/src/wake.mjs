import { execFile } from "node:child_process";
import { WAKE_PROMPT } from "./state.mjs";

/**
 * Trigger an idle Antigravity TUI hosted in Herdr to start a turn and drain
 * the intercom inbox via PreInvocation hook.
 *
 * Uses `hc send --if idle` (without --force) so Herdr natively skips if the
 * terminal is busy or if the user has an unfinished draft in the input box.
 */
export function triggerHerdrIdleWake(env = process.env) {
  const mode = (env.AGY_INTERCOM_IDLE_WAKE ?? "herdr").trim().toLowerCase();
  if (mode === "off" || mode === "false" || mode === "0") {
    return Promise.resolve({ triggered: false, reason: "disabled" });
  }

  const terminalId = env.HC_TERMINAL_ID?.trim();
  const terminalSocket = env.HC_TERMINAL_SOCKET?.trim();
  if (!terminalId || !terminalSocket) {
    return Promise.resolve({ triggered: false, reason: "no_herdr_env" });
  }

  return new Promise((resolve) => {
    execFile(
      "hc",
      ["send", "--if", "idle", terminalId, WAKE_PROMPT],
      {
        env: { ...env, HC_SOCKET: terminalSocket },
        timeout: 5_000,
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ triggered: false, reason: stderr?.trim() || err.message });
          return;
        }
        resolve({ triggered: true, output: stdout?.trim() || "" });
      },
    );
  });
}
