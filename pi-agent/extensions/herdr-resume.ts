import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

const STRIP_VALUE_FLAGS = new Set([
  "--session",
  "--session-id",
  "--fork",
  "--export",
  "-p",
  "--print",
  "--mode",
  "--api-key",
]);

const STRIP_BOOL_FLAGS = new Set([
  "-c",
  "--continue",
  "-r",
  "--resume",
  "--no-session",
]);

const KEEP_VALUE_FLAGS = new Set([
  "--provider",
  "--model",
  "--thinking",
  "--skill",
  "--extension",
  "-e",
  "--prompt-template",
  "--theme",
  "--system-prompt",
  "--append-system-prompt",
  "--session-dir",
  "--tools",
]);

function shellQuoteArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function readBootId(): string | null {
  try {
    return fs.readFileSync(BOOT_ID_PATH, "utf-8").trim() || null;
  } catch {
    return null;
  }
}

function isValidTerminalId(id: string | undefined): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_.-]+$/.test(id);
}

function getHerdrResumeDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state");
  return path.join(base, "herdr-resume", "panes");
}

export function buildPiResumeCommand(argv: string[], sessionFile: string): string | null {
  if (!sessionFile || !sessionFile.startsWith("/")) return null;
  const tokens = Array.isArray(argv) ? argv.slice(2) : [];

  const kept: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") break;

    const eqIdx = tok.indexOf("=");
    const flagName = eqIdx === -1 ? tok : tok.slice(0, eqIdx);

    if (STRIP_BOOL_FLAGS.has(flagName)) continue;
    if (STRIP_VALUE_FLAGS.has(flagName)) {
      if (eqIdx === -1 && i + 1 < tokens.length) i += 1;
      continue;
    }

    if (KEEP_VALUE_FLAGS.has(flagName)) {
      kept.push(tok);
      if (eqIdx === -1 && i + 1 < tokens.length) {
        kept.push(tokens[++i]);
      }
      continue;
    }

    if (tok.startsWith("-")) {
      kept.push(tok);
    }
  }

  return ["pi", ...kept, "--session", sessionFile].map(shellQuoteArg).join(" ");
}

function resolvePiDisplayAlias(pi: ExtensionAPI, ctx: ExtensionContext): string | null {
  const fromPi = typeof pi.getSessionName === "function" ? pi.getSessionName()?.trim() : "";
  if (fromPi) return fromPi;
  const fromCtx = (ctx.sessionManager as { getSessionName?: () => string | undefined } | undefined)
    ?.getSessionName?.()
    ?.trim();
  return fromCtx || null;
}

export default function herdrResume(pi: ExtensionAPI) {
  const terminalId = process.env.HC_TERMINAL_ID?.trim();
  if (!isValidTerminalId(terminalId)) return;

  let rootTui = false;

  const persist = (ctx: ExtensionContext) => {
    const mode = (ctx as { mode?: string }).mode;
    if (mode && mode !== "tui") return;
    if (!rootTui && mode !== "tui") return;

    const sessionFile = ctx.sessionManager?.getSessionFile?.();
    if (!sessionFile || !sessionFile.startsWith("/")) return;

    const command = buildPiResumeCommand(process.argv, sessionFile);
    if (!command) return;

    const dir = getHerdrResumeDir(process.env);
    const file = path.join(dir, `${terminalId}.json`);
    const payload = {
      terminalId,
      agent: "pi",
      sessionId: ctx.sessionManager?.getSessionId?.() || sessionFile,
      alias: resolvePiDisplayAlias(pi, ctx),
      command,
      cwd: ctx.cwd || process.cwd(),
      pid: process.pid,
      bootId: readBootId(),
      updatedAt: Date.now(),
    };

    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {
      // Non-fatal; never interfere with Pi session lifecycle.
    }
  };

  pi.on("session_start", (_event, ctx) => {
    if ((ctx as { mode?: string }).mode !== "tui") return;
    rootTui = true;
    persist(ctx);
  });

  pi.on("session_switch", (_event, ctx) => {
    if (!rootTui) return;
    persist(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    if (!rootTui) return;
    persist(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!rootTui) return;
    persist(ctx);
  });
}
