import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BOOT_ID_PATH = "/proc/sys/kernel/random/boot_id";

// Flags to drop from a recorded `agy` command before appending `--resume <cid>`.
const STRIP_VALUE_FLAGS = new Set([
  "-r",
  "--resume",
  "--conversation",
  "-p",
  "--print",
  "--prompt",
  "-i",
  "--prompt-interactive",
  "--input-format",
  "--output-format",
  "--json-schema",
  "--print-timeout",
]);

const STRIP_BOOL_FLAGS = new Set([
  "-c",
  "--continue",
  "--disable-slash-commands",
  "--new-project",
]);

// Flags whose next argv token is their value (preserved across resume).
const KEEP_VALUE_FLAGS = new Set([
  "--agent",
  "--add-dir",
  "--effort",
  "--log-file",
  "--mode",
  "--model",
  "--project",
  "--settings",
]);

const HEADLESS_FLAGS = new Set(["-p", "--print", "--prompt"]);
const AGY_SUBCOMMANDS = new Set([
  "acp",
  "agent",
  "agents",
  "changelog",
  "conversations",
  "help",
  "install",
  "login",
  "logout",
  "mcp",
  "mic-serve",
  "models",
  "plugin",
  "plugins",
  "remote-control",
  "update",
  "usage",
]);

export function shellQuoteArg(arg) {
  const str = String(arg);
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(str)) return str;
  return `'${str.replace(/'/g, "'\\''")}'`;
}

export function readBootId() {
  try {
    return fs.readFileSync(BOOT_ID_PATH, "utf-8").trim() || null;
  } catch {
    return null;
  }
}

export function readProcCmdline(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
    const parts = raw.split("\0").filter(Boolean);
    return parts.length > 0 ? parts : null;
  } catch {
    return null;
  }
}

export function getHerdrResumeDir(env = process.env) {
  const base = env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state");
  return path.join(base, "herdr-resume", "panes");
}

export function isValidTerminalId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_.-]+$/.test(id);
}

/**
 * Build an interactive `agy` resume command from the launching argv (e.g. from
 * `/proc/<pid>/cmdline`), preserving flags like `--agent supervisor`, `--model`,
 * `--add-dir`, etc., while stripping one-shot/old-resume flags.
 * Returns `null` for headless (`-p`/`--print`) or non-interactive subcommands.
 */
export function buildAgyResumeCommand(argv, conversationId) {
  if (!conversationId) return null;
  const tokens = Array.isArray(argv) ? argv.slice(1) : [];

  // Refuse to record headless print runs or CLI subcommands (e.g. `agy acp`).
  if (tokens.length > 0 && AGY_SUBCOMMANDS.has(tokens[0])) return null;
  for (const tok of tokens) {
    if (HEADLESS_FLAGS.has(tok) || tok.startsWith("--print=") || tok.startsWith("--prompt=")) {
      return null;
    }
  }

  const kept = [];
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

  const cmdTokens = ["agy", ...kept, "--resume", conversationId];
  return cmdTokens.map(shellQuoteArg).join(" ");
}

export function recordAgyHerdrResume({
  conversationId,
  alias = null,
  cwd = process.cwd(),
  agyPid,
  argv,
  env = process.env,
} = {}) {
  const terminalId = env.HC_TERMINAL_ID?.trim();
  if (!isValidTerminalId(terminalId) || !conversationId) return false;

  const resolvedArgv = argv ?? readProcCmdline(agyPid);
  const command = buildAgyResumeCommand(resolvedArgv, conversationId);
  if (!command) return false;

  const bootId = readBootId();
  const dir = getHerdrResumeDir(env);
  const file = path.join(dir, `${terminalId}.json`);
  const payload = {
    terminalId,
    agent: "agy",
    sessionId: conversationId,
    alias: alias || null,
    command,
    cwd: cwd || process.cwd(),
    pid: Number.isSafeInteger(agyPid) && agyPid > 0 ? agyPid : null,
    bootId,
    updatedAt: Date.now(),
  };

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}
