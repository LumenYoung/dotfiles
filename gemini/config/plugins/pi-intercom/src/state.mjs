import fs from "node:fs";
import path from "node:path";
import { getIntercomDirPath } from "./protocol.mjs";

export const WAKE_PROMPT = ".";
export const LEGACY_WAKE_PROMPT = "Check intercom inbox";
const WRAPPER_COMMS = new Set(["node", "sh", "bash", "dash", "zsh", "fish", "env"]);

export function getAgyRuntimeDir(env = process.env) {
  const dir = path.join(getIntercomDirPath(env), "agy");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function readProcParent(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
    const closeIdx = stat.lastIndexOf(")");
    if (closeIdx === -1) return null;
    const comm = stat.slice(stat.indexOf("(") + 1, closeIdx);
    const fields = stat.slice(closeIdx + 2).split(" ");
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    return Number.isSafeInteger(ppid) && ppid > 0 ? { comm, ppid } : null;
  } catch {
    return null;
  }
}

/**
 * Walk up /proc from process.ppid past transient shell/node wrappers so both
 * the stdio MCP server and every hook invocation resolve the exact same agy PID.
 */
export function findAgyRootPid(startPid = process.ppid) {
  let pid = startPid;
  let lastValid = startPid;
  for (let depth = 0; depth < 8 && pid > 1; depth++) {
    const info = readProcParent(pid);
    if (!info) break;
    lastValid = pid;
    if (!WRAPPER_COMMS.has(info.comm)) {
      return pid;
    }
    pid = info.ppid;
  }
  return lastValid;
}

export function readProcCwd(pid) {
  try {
    return fs.readlinkSync(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

/**
 * Antigravity holds an open fd on `.../presence/<mainConversationId>.lock` ONLY
 * for the active top-level conversation — never for subagent conversations.
 * Reading `/proc/<agyPid>/fd` gives the authoritative main conversation ID
 * even when subagents run inside the same agy process or after `/new`/`/clear`.
 */
export function readMainConversationId(pid) {
  try {
    const fdDir = `/proc/${pid}/fd`;
    const entries = fs.readdirSync(fdDir);
    for (const entry of entries) {
      let target;
      try {
        target = fs.readlinkSync(path.join(fdDir, entry));
      } catch {
        continue;
      }
      const match = target.match(/\/presence\/([0-9a-f-]{36})\.lock$/i);
      if (match) return match[1];
    }
  } catch {
    // Non-Linux or inaccessible /proc
  }
  return null;
}

/**
 * Fallback subagent check (works even when no presence lock is held, e.g. headless `agy -p`):
 * a parent conversation records every spawned subagent at
 * `<agyStateDir>/brain/<parentCid>/.system_generated/subagents/<subCid>.json`.
 */
export function isSubagentRecord(subConversationId, parentConversationId, artifactDirectoryPath) {
  if (!subConversationId || !parentConversationId || subConversationId === parentConversationId) {
    return false;
  }
  const agyStateDir = artifactDirectoryPath
    ? path.resolve(artifactDirectoryPath, "..", "..")
    : path.join(os.homedir(), ".gemini", "antigravity-cli");
  const recordPath = path.join(
    agyStateDir,
    "brain",
    parentConversationId,
    ".system_generated",
    "subagents",
    `${subConversationId}.json`,
  );
  try {
    return fs.existsSync(recordPath);
  } catch {
    return false;
  }
}

export function getIpcSocketPath(agyPid = findAgyRootPid(), env = process.env) {
  return path.join(getAgyRuntimeDir(env), `ipc-${agyPid}.sock`);
}

export function getSessionMetaPath(agyPid = findAgyRootPid(), env = process.env) {
  return path.join(getAgyRuntimeDir(env), `meta-${agyPid}.json`);
}

export function writeSessionMeta(meta, agyPid = findAgyRootPid(), env = process.env) {
  const file = getSessionMetaPath(agyPid, env);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...meta, updatedAt: Date.now() }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readSessionMeta(agyPid = findAgyRootPid(), env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(getSessionMetaPath(agyPid, env), "utf-8"));
  } catch {
    return null;
  }
}

export function removeSessionFiles(agyPid = findAgyRootPid(), env = process.env) {
  for (const file of [getIpcSocketPath(agyPid, env), getSessionMetaPath(agyPid, env)]) {
    try { fs.unlinkSync(file); } catch {}
  }
}

function getAliasesPath(env = process.env) {
  return path.join(getAgyRuntimeDir(env), "aliases.json");
}

function readAliasesMap(env = process.env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(getAliasesPath(env), "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function getSavedAlias(conversationId, env = process.env) {
  if (!conversationId) return undefined;
  const entry = readAliasesMap(env)[conversationId];
  if (typeof entry === "string" && entry.trim()) return entry.trim();
  if (entry && typeof entry.alias === "string" && entry.alias.trim()) return entry.alias.trim();
  return undefined;
}

export function saveAlias(conversationId, alias, env = process.env) {
  if (!conversationId || !alias?.trim()) return;
  const map = readAliasesMap(env);
  map[conversationId] = { alias: alias.trim(), updatedAt: Date.now() };
  // Keep file bounded to the most recent 200 conversations.
  const entries = Object.entries(map).sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0)).slice(0, 200);
  const file = getAliasesPath(env);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries), null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function defaultFallbackAlias(cwd) {
  const base = path.basename(cwd || process.cwd()) || "session";
  return `agy-${base}`;
}

export function shortSessionId(id) {
  return typeof id === "string" ? id.slice(0, 8) : "unknown";
}

export function canonicalizeCwd(targetCwd, baseCwd = process.cwd()) {
  const resolved = path.resolve(baseCwd, targetCwd || ".");
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

export function resolvePeerTarget(sessions, selfId, { to, cwd, baseCwd }) {
  let pool = sessions.filter((s) => s.id !== selfId);

  if (cwd) {
    const wanted = canonicalizeCwd(cwd, baseCwd);
    pool = pool.filter((s) => canonicalizeCwd(s.cwd, baseCwd) === wanted);
    if (!to) {
      if (pool.length === 1) return { session: pool[0] };
      if (pool.length === 0) return { error: `No active peer found in ${wanted}.` };
      const list = pool.map((s) => `${s.name || "(unnamed)"} (${shortSessionId(s.id)})`).join(", ");
      return { error: `Multiple peers in ${wanted}: ${list}. Specify 'to'.` };
    }
  }

  if (!to) return { error: "Provide 'to' (session name, full ID, or short ID prefix) or 'cwd'." };
  const query = String(to).trim();
  if (!query) return { error: "Target 'to' cannot be empty." };

  const exactId = pool.find((s) => s.id === query);
  if (exactId) return { session: exactId };

  const lower = query.toLowerCase();
  const exactNames = pool.filter((s) => s.name?.toLowerCase() === lower);
  if (exactNames.length === 1) return { session: exactNames[0] };
  if (exactNames.length > 1) {
    return { error: `Ambiguous name '${query}': ${exactNames.map((s) => `${s.name} (${shortSessionId(s.id)})`).join(", ")}. Use the short ID.` };
  }

  const idPrefixes = pool.filter((s) => s.id.startsWith(query));
  if (idPrefixes.length === 1) return { session: idPrefixes[0] };
  if (idPrefixes.length > 1) {
    return { error: `Ambiguous ID prefix '${query}': ${idPrefixes.map((s) => shortSessionId(s.id)).join(", ")}.` };
  }

  const namePrefixes = pool.filter((s) => s.name?.toLowerCase().startsWith(lower));
  if (namePrefixes.length === 1) return { session: namePrefixes[0] };
  if (namePrefixes.length > 1) {
    return { error: `Ambiguous name prefix '${query}': ${namePrefixes.map((s) => `${s.name} (${shortSessionId(s.id)})`).join(", ")}.` };
  }

  return { error: `No connected peer matches '${query}'. Call intercom({ action: "list" }) to see active peers.` };
}

export function formatSessionLine(s, selfId) {
  const isSelf = s.id === selfId;
  const label = s.name ? `${s.name} (${shortSessionId(s.id)})` : shortSessionId(s.id);
  const parts = [
    isSelf ? `* ${label} [self]` : `- ${label}`,
    `status=${s.status || "idle"}`,
    `model=${s.model || "unknown"}`,
    `cwd=${s.cwd}`,
  ];
  if (s.herdrLocation?.status === "current") {
    parts.push(`herdr=${s.herdrLocation.workspace.label}/${s.herdrLocation.tab.label}/${s.herdrLocation.paneId}`);
  } else if (s.herdrTerminalId) {
    parts.push(`herdr=${s.herdrTerminalId}`);
  }
  return parts.join(" | ");
}

export function formatInboundMessages(entries) {
  const blocks = entries.map(({ from, message }) => {
    const senderLabel = from.name ? `${from.name} (${shortSessionId(from.id)})` : shortSessionId(from.id);
    const kind = message.expectsReply
      ? "INTERCOM ASK (reply expected)"
      : message.replyTo
        ? `INTERCOM REPLY (to ${message.replyTo})`
        : "INTERCOM MESSAGE";

    const lines = [
      `[${kind}] From: ${senderLabel} | cwd: ${from.cwd} | messageId: ${message.id}`,
      "",
      message.content?.text ?? "",
    ];

    if (Array.isArray(message.content?.attachments) && message.content.attachments.length > 0) {
      lines.push("", "Attachments:");
      for (const att of message.content.attachments) {
        const lang = att.language || "";
        lines.push(`--- ${att.type}: ${att.name} ---`, "```" + lang, att.content, "```");
      }
    }

    if (message.expectsReply) {
      lines.push(
        "",
        `Action required: Answer this peer using the intercom tool with action="reply", replyTo="${message.id}", to="${shortSessionId(from.id)}".`,
      );
    }
    return lines.join("\n");
  });

  return blocks.join("\n\n========================================\n\n");
}
