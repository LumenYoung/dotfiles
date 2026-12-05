#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio <-> Streamable HTTP proxy for IWE.
 *
 * Reads the endpoint URL and bearerTokenEnv from ~/.config/mcp/mcp.json
 * (falling back to https://mem.lumeny.io/mcp and IWE_KEY) so credentials stay
 * purely in environment variables and single-source-of-truth config is shared
 * with dotfiles/mcp/mcp.json.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const DEFAULT_URL = "https://mem.lumeny.io/mcp";
const DEFAULT_TOKEN_ENV = "IWE_KEY";

function loadServerConfig() {
  const candidates = [
    process.env.IWE_MCP_CONFIG,
    path.join(os.homedir(), ".config", "mcp", "mcp.json"),
  ].filter(Boolean);

  let url = process.env.IWE_MCP_URL || DEFAULT_URL;
  let tokenEnv = process.env.IWE_TOKEN_ENV || DEFAULT_TOKEN_ENV;

  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const iwe = parsed?.mcpServers?.iwe;
      if (iwe && typeof iwe === "object") {
        if (!process.env.IWE_MCP_URL && typeof iwe.url === "string" && iwe.url.trim()) {
          url = iwe.url.trim();
        }
        if (
          !process.env.IWE_TOKEN_ENV &&
          typeof iwe.bearerTokenEnv === "string" &&
          iwe.bearerTokenEnv.trim()
        ) {
          tokenEnv = iwe.bearerTokenEnv.trim();
        }
        break;
      }
    } catch {
      // Ignore missing or unreadable shared config and use defaults.
    }
  }

  return { url, tokenEnv };
}

const { url: MCP_URL, tokenEnv: TOKEN_ENV } = loadServerConfig();

let mcpSessionId = null;
let protocolVersion = null;
let cachedInitialize = null;
let cachedInitializedNotification = null;

function writeStdout(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function writeJsonRpcError(id, code, message) {
  if (id === undefined || id === null) return;
  writeStdout({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
}

function parseSseMessages(bodyText) {
  const messages = [];
  const events = bodyText.split(/\r?\n\r?\n/);
  for (const rawEvent of events) {
    if (!rawEvent.trim()) continue;
    const dataLines = [];
    for (const line of rawEvent.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (Array.isArray(parsed)) {
        messages.push(...parsed);
      } else {
        messages.push(parsed);
      }
    } catch {
      // Skip non-JSON SSE control frames.
    }
  }
  return messages;
}

function buildHeaders(token) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
  };
  if (mcpSessionId) headers["mcp-session-id"] = mcpSessionId;
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  return headers;
}

async function postJsonRpc(msg, token) {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: buildHeaders(token),
    body: JSON.stringify(msg),
  });

  const nextSid = res.headers.get("mcp-session-id");
  if (nextSid) mcpSessionId = nextSid;

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const bodyText = await res.text();
  return { res, contentType, bodyText };
}

async function reinitializeSession(token) {
  if (!cachedInitialize) return false;
  mcpSessionId = null;
  const { res, contentType, bodyText } = await postJsonRpc(cachedInitialize, token);
  if (!res.ok) return false;
  let initMsg = null;
  if (contentType.includes("text/event-stream")) {
    initMsg = parseSseMessages(bodyText)[0] ?? null;
  } else if (bodyText.trim()) {
    try {
      initMsg = JSON.parse(bodyText);
    } catch {
      initMsg = null;
    }
  }
  if (initMsg?.result?.protocolVersion) {
    protocolVersion = String(initMsg.result.protocolVersion);
  }
  if (cachedInitializedNotification) {
    await postJsonRpc(cachedInitializedNotification, token).catch(() => {});
  }
  return true;
}

async function handleMessage(msg) {
  const isRequest = msg && typeof msg === "object" && msg.id !== undefined && msg.id !== null;
  const token = process.env[TOKEN_ENV];

  if (!token || !token.trim()) {
    writeJsonRpcError(
      msg?.id,
      -32001,
      `Missing ${TOKEN_ENV} environment variable for IWE MCP (${MCP_URL}). Export ${TOKEN_ENV} and restart.`,
    );
    return;
  }

  if (msg?.method === "initialize") {
    cachedInitialize = msg;
    if (msg?.params?.protocolVersion) {
      protocolVersion = String(msg.params.protocolVersion);
    }
  } else if (msg?.method === "notifications/initialized") {
    cachedInitializedNotification = msg;
  }

  let { res, contentType, bodyText } = await postJsonRpc(msg, token.trim());

  // Recover transparently if the remote Streamable HTTP session expired.
  if (res.status === 404 && mcpSessionId && msg?.method !== "initialize") {
    const recovered = await reinitializeSession(token.trim());
    if (recovered) {
      ({ res, contentType, bodyText } = await postJsonRpc(msg, token.trim()));
    }
  }

  if (res.status === 202 || res.status === 204 || !bodyText.trim()) {
    return;
  }

  if (!res.ok) {
    const snippet = bodyText.trim().slice(0, 400);
    writeJsonRpcError(
      msg?.id,
      -32000,
      `IWE MCP HTTP ${res.status} from ${MCP_URL}${snippet ? `: ${snippet}` : ""}`,
    );
    return;
  }

  if (contentType.includes("text/event-stream")) {
    const responses = parseSseMessages(bodyText);
    for (const item of responses) {
      if (msg?.method === "initialize" && item?.result?.protocolVersion) {
        protocolVersion = String(item.result.protocolVersion);
      }
      writeStdout(item);
    }
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch (err) {
    if (isRequest) {
      writeJsonRpcError(msg.id, -32700, `Invalid JSON from IWE MCP: ${err.message}`);
    }
    return;
  }

  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (msg?.method === "initialize" && item?.result?.protocolVersion) {
      protocolVersion = String(item.result.protocolVersion);
    }
    writeStdout(item);
  }
}

// Keep serialization per incoming line so initialize completes before follow-up calls.
let queue = Promise.resolve();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  queue = queue.then(() =>
    handleMessage(parsed).catch((err) => {
      writeJsonRpcError(parsed?.id, -32603, `IWE MCP proxy error: ${err?.message || String(err)}`);
    }),
  );
});

async function shutdown() {
  const token = process.env[TOKEN_ENV];
  if (mcpSessionId && token && token.trim()) {
    try {
      await fetch(MCP_URL, {
        method: "DELETE",
        headers: buildHeaders(token.trim()),
        signal: AbortSignal.timeout(1500),
      });
    } catch {
      // Best-effort session teardown.
    }
  }
  process.exit(0);
}

rl.on("close", () => {
  queue.finally(() => shutdown());
});
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
