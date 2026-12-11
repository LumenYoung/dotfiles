#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultFallbackAlias, findAgyRootPid, getSavedAlias, readSessionMeta } from "./state.mjs";

function displayWidth(str) {
  let width = 0;
  for (const ch of str) {
    const code = ch.codePointAt(0);
    // Count common CJK / fullwidth ranges as 2 columns.
    if (
      (code >= 0x1100 && code <= 0x115f)
      || (code >= 0x2e80 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe10 && code <= 0xfe6f)
      || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6)
      || (code >= 0x20000 && code <= 0x3fffd)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

function truncateDisplay(str, maxWidth) {
  if (!Number.isFinite(maxWidth)) return str;
  if (maxWidth <= 0) return "";
  if (displayWidth(str) <= maxWidth) return str;
  if (maxWidth <= 1) return "…";
  let out = "";
  let used = 0;
  for (const ch of str) {
    const w = displayWidth(ch);
    if (used + w > maxWidth - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

function sanitizeLabel(str) {
  return String(str ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
}

export function resolveSessionLabel(payload = {}, env = process.env, { sessionMeta } = {}) {
  const conversationId = payload?.conversation_id || payload?.session_id || "";
  if (conversationId) {
    const saved = getSavedAlias(conversationId, env);
    if (saved) return { kind: "alias", label: saved };
  }

  const meta = sessionMeta !== undefined ? sessionMeta : readSessionMeta(findAgyRootPid(), env);
  const skipEnvAlias = Boolean(
    meta?.conversationId
    && ((meta.conversationId === conversationId && meta.runtimeFallbackAlias)
      || (conversationId && meta.conversationId !== conversationId)),
  );
  const envAlias = skipEnvAlias ? "" : (env?.AGY_INTERCOM_ALIAS?.trim() || "");
  if (envAlias) return { kind: "alias", label: envAlias };

  const title = typeof payload?.conversation_title === "string" ? payload.conversation_title.trim() : "";
  if (title) return { kind: "title", label: title };

  const cwd = payload?.workspace?.current_dir || payload?.cwd || "";
  const fallback = cwd ? defaultFallbackAlias(cwd) : "unnamed";
  return { kind: "fallback", label: fallback };
}

export function formatStatusLine(payload = {}, env = process.env, opts = {}) {
  const resolved = resolveSessionLabel(payload, env, opts);
  const label = sanitizeLabel(resolved.label) || "unnamed";
  const termWidth = Number.isFinite(payload?.terminal_width) && payload.terminal_width > 0
    ? Math.max(12, payload.terminal_width - 2)
    : Infinity;

  if (resolved.kind === "alias") {
    const prefix = "alias: ";
    const text = truncateDisplay(label, termWidth - prefix.length);
    return `\x1b[1;36m${prefix}\x1b[0m\x1b[1;97m${text}\x1b[0m`;
  }
  if (resolved.kind === "title") {
    const prefix = "session: ";
    const text = truncateDisplay(label, termWidth - prefix.length);
    return `\x1b[2m${prefix}\x1b[0m\x1b[37m${text}\x1b[0m`;
  }
  const prefix = "alias: ";
  const suffix = " (auto)";
  const availWithSuffix = termWidth - prefix.length - suffix.length;
  if (availWithSuffix >= 4) {
    const text = truncateDisplay(label, availWithSuffix);
    return `\x1b[2m${prefix}${text}${suffix}\x1b[0m`;
  }
  const text = truncateDisplay(label, termWidth - prefix.length);
  return `\x1b[2m${prefix}${text}\x1b[0m`;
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
  try {
    const raw = fs.readFileSync(0, "utf-8").trim();
    const payload = raw ? JSON.parse(raw) : {};
    process.stdout.write(`${formatStatusLine(payload, process.env)}\n`);
  } catch {
    process.stdout.write(`${formatStatusLine({}, process.env)}\n`);
  }
}
